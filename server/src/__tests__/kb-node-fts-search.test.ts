// [BOT-MEM-1A] KB 검색: 0135 GIN FTS + 이스케이프된 ILIKE 폴백 (embedded PostgreSQL, 모킹 없음).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentKbGrants, agents, companies, createDb, knowledgeBases, knowledgeNodes, type Db } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { escapeLikePattern } from "../services/knowledge/kb-node-search.js";
import { searchKbNodes } from "../services/knowledge/kb-nodes.js";

describe("escapeLikePattern", () => {
  it("escapes backslash first, then % and _", () => {
    expect(escapeLikePattern("a\\b%c_d")).toBe("a\\\\b\\%c\\_d");
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping kb-fts-search DB tests: ${support.reason ?? "unsupported"}`);

describeDb("searchKbNodes GIN FTS + escaped ILIKE fallback", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("kb-fts-search-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedKb(kbCount = 1) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "KB FTS Co", issuePrefix: randomUUID(), requireBoardApprovalForNewAgents: false });
    const kbIds: string[] = [];
    for (let i = 0; i < kbCount; i++) {
      const kbId = randomUUID();
      await db.insert(knowledgeBases).values({ id: kbId, companyId, name: `KB ${i}`, type: "ontology" });
      kbIds.push(kbId);
    }
    return { companyId, kbIds };
  }
  type NodeSeed = Partial<typeof knowledgeNodes.$inferInsert> & { slug: string; title: string };
  const insertNodes = (companyId: string, kbId: string, nodes: NodeSeed[]) =>
    db.insert(knowledgeNodes).values(nodes.map((n) => ({ companyId, kbId, ...n })));
  const t0 = Date.parse("2026-01-01T00:00:00Z");

  it("GIN index idx_knowledge_nodes_fts is used for the exact 0135 expression", async () => {
    const { companyId, kbIds } = await seedKb();
    await insertNodes(companyId, kbIds[0], Array.from({ length: 5 }, (_, i) => ({ slug: `plan-${i}`, title: `plan node ${i}`, content: "body" })));
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      return tx.execute(sql`EXPLAIN (FORMAT JSON) SELECT id FROM knowledge_nodes WHERE to_tsvector('simple', coalesce("title", '') || ' ' || coalesce("summary", '') || ' ' || coalesce("content", '')) @@ plainto_tsquery('simple', 'plan')`);
    });
    expect(JSON.stringify(plan)).toContain("idx_knowledge_nodes_fts");
  });

  it("finds an older target beyond the former 200-row scan cap", async () => {
    const { companyId, kbIds } = await seedKb();
    await insertNodes(companyId, kbIds[0], [{ slug: "target", title: "Calibration target", content: "quantumfluxcalibration procedure", updatedAt: new Date(t0 - 86_400_000) }]);
    await insertNodes(companyId, kbIds[0], Array.from({ length: 210 }, (_, i) => ({
      slug: `noise-${i}`, title: `noise ${i}`, content: "unrelated filler", updatedAt: new Date(t0 + i * 1000),
    })));
    const hits = await searchKbNodes(db, { companyId, query: "quantumfluxcalibration" });
    expect(hits.map((h) => h.slug)).toEqual(["target"]);
  });

  it("matches Korean substrings and treats % and backslash literally", async () => {
    const { companyId, kbIds } = await seedKb();
    await insertNodes(companyId, kbIds[0], [
      { slug: "node-a", title: "초미세먼지예보 가이드", content: "rate 100% literal\\slash" },
      { slug: "node-b", title: "일반 문서", content: "rate 1000 literalXslash" },
    ]);
    const slugs = async (query: string) => (await searchKbNodes(db, { companyId, query })).map((h) => h.slug);
    expect(await slugs("미세먼지")).toEqual(["node-a"]);
    expect(await slugs("100%")).toEqual(["node-a"]);
    expect(await slugs("literal\\slash")).toEqual(["node-a"]);
  });

  it("orders ties by score, certified, updatedAt, id and defaults NaN limit to 5", async () => {
    const { companyId, kbIds } = await seedKb();
    const mk = (id: string, slug: string, ms: number) => ({ id, slug, title: "tiebreakword entry", updatedAt: new Date(t0 + ms) });
    await insertNodes(companyId, kbIds[0], [
      mk("00000000-0000-4000-8000-0000000000a1", "tb-1", 3000),
      mk("00000000-0000-4000-8000-0000000000a2", "tb-2", 2000),
      mk("00000000-0000-4000-8000-0000000000a3", "tb-3", 2000),
      mk("00000000-0000-4000-8000-0000000000a4", "tb-4", 1000),
      mk("00000000-0000-4000-8000-0000000000a5", "tb-5", 1000),
      mk("00000000-0000-4000-8000-0000000000a6", "tb-6", 0),
    ]);
    const hits = await searchKbNodes(db, { companyId, query: "tiebreakword", limit: Number.NaN });
    expect(hits.map((h) => h.slug)).toEqual(["tb-1", "tb-3", "tb-2", "tb-5", "tb-4"]);
  });

  it("excludes retired nodes and non-granted KBs from both FTS and ILIKE", async () => {
    const { companyId, kbIds } = await seedKb(2);
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Reader", status: "active" });
    await db.insert(agentKbGrants).values({ agentId, kbId: kbIds[0], grantedBy: "test" });
    await insertNodes(companyId, kbIds[0], [
      { slug: "live", title: "scopeword live", content: "scopeword" },
      { slug: "gone", title: "scopeword retired", content: "scopeword", status: "retired" },
      { slug: "gone-ko", title: "스코프단어 retired", status: "retired" },
      { slug: "live-ko", title: "스코프단어 live" },
    ]);
    await insertNodes(companyId, kbIds[1], [
      { slug: "other", title: "scopeword other kb", content: "scopeword" },
      { slug: "other-ko", title: "스코프단어 other kb" },
    ]);
    const slugs = async (query: string) => (await searchKbNodes(db, { companyId, agentId, query })).map((h) => h.slug).sort();
    expect(await slugs("scopeword")).toEqual(["live"]);
    expect(await slugs("스코프")).toEqual(["live-ko"]);
  });
});
