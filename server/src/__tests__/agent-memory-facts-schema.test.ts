import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AGENT_MEMORY_IMPORTANCES,
  AGENT_MEMORY_SCOPE_KINDS,
  agentMemoryFacts,
  agents,
  companies,
  createDb,
} from "@paperwork/db";
import { AGENT_MEMORY_KINDS } from "@paperwork/db/schema/agent_memory_facts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const [companyA, companyB, agentA, agentB] = Array.from({ length: 4 }, () => randomUUID());
const migrationsDirUrl = new URL("../../../packages/db/src/migrations/", import.meta.url);
const sql0160Url = new URL("0160_agent_memory_facts.sql", migrationsDirUrl);
const sql0162Url = new URL("0162_agent_memory_facts_kind_supersede.sql", migrationsDirUrl);
const journalUrl = new URL("meta/_journal.json", migrationsDirUrl);

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("amf-0162-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: companyA, name: "Memory Co A", issuePrefix: "MEMA" },
    { id: companyB, name: "Memory Co B", issuePrefix: "MEMB" },
  ]);
  await db.insert(agents).values([
    { id: agentA, companyId: companyA, name: "Memory Agent A" },
    { id: agentB, companyId: companyB, name: "Memory Agent B" },
  ]);
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

async function replayMigration(migrationSql: string) {
  for (const stmt of migrationSql.split("--> statement-breakpoint")) {
    if (stmt.trim()) await db.execute(sql.raw(stmt));
  }
}

async function expectPgErrorCode(work: Promise<unknown>, expectedCode: string) {
  let caught: unknown = null;
  try {
    await work;
  } catch (err) {
    caught = err;
  }
  const e = caught as { code?: string; cause?: { code?: string } } | null;
  expect(e?.code ?? e?.cause?.code).toBe(expectedCode);
}

describe("0160+0162 agent_memory_facts schema & constraints", () => {
  it("applies both migrations on startup, keeps _journal.json monotonic, and replays idempotently", async () => {
    const [rawJournal, migrationSql0160, migrationSql0162, dirEntries] = await Promise.all([
      readFile(journalUrl, "utf8"),
      readFile(sql0160Url, "utf8"),
      readFile(sql0162Url, "utf8"),
      readdir(migrationsDirUrl),
    ]);
    const journal = JSON.parse(rawJournal) as {
      entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
    };
    const sqlFileCount = dirEntries.filter((f) => f.endsWith(".sql")).length;
    const hashes = [migrationSql0160, migrationSql0162].map((s) => createHash("sha256").update(s).digest("hex"));

    const [reg] = await db.execute<{ regclass: string | null }>(
      sql`SELECT to_regclass('public.agent_memory_facts') AS regclass`,
    );
    expect(reg?.regclass).toBe("agent_memory_facts");

    const [migCount] = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`,
    );
    expect(migCount?.count).toBe(sqlFileCount);
    expect(migCount?.count).toBeGreaterThanOrEqual(journal.entries.length);

    for (const hash of hashes) {
      expect(await db.execute<{ hash: string }>(sql`SELECT hash FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`)).toHaveLength(1);
    }

    expect(new Set(journal.entries.map((e) => e.idx)).size).toBe(journal.entries.length);
    const e159 = journal.entries.find((e) => e.idx === 159);
    const e160 = journal.entries.find((e) => e.idx === 160);
    const e161 = journal.entries.find((e) => e.idx === 161);
    const e162 = journal.entries.find((e) => e.idx === 162);
    expect(e159?.tag).toBe("0159_mission_finding_suppressions");
    expect(e160).toEqual({
      idx: 160,
      version: e159?.version,
      when: 1797450000000,
      tag: "0160_agent_memory_facts",
      breakpoints: true,
    });
    expect(e161?.tag).toBe("0161_collab_messages_fts_idx");
    expect(e162).toEqual({
      idx: 162,
      version: e161?.version,
      when: 1797600000000,
      tag: "0162_agent_memory_facts_kind_supersede",
      breakpoints: true,
    });
    expect(e160 && e159 ? e160.when > e159.when : false).toBe(true);
    expect(e162 && e161 ? e162.when > e161.when : false).toBe(true);
    expect(AGENT_MEMORY_SCOPE_KINDS).toEqual(["company", "project", "mission", "thread", "agent"]);
    expect(AGENT_MEMORY_IMPORTANCES).toEqual(["low", "normal", "high", "critical"]);
    expect(AGENT_MEMORY_KINDS).toEqual(["rule", "suppression", "dossier"]);

    await replayMigration(migrationSql0160);
    await replayMigration(migrationSql0160);
    await replayMigration(migrationSql0162);
    await replayMigration(migrationSql0162);
  });

  it("matches all 19 column metadata specs, key partial indexes, and Drizzle config", async () => {
    const cols = await db.execute<{
      column_name: string; data_type: string; is_nullable: string; column_default: string | null;
    }>(sql`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agent_memory_facts'
      ORDER BY ordinal_position
    `);
    expect(cols.map((c) => c.column_name)).toEqual([
      "id", "company_id", "agent_id", "scope_kind", "scope_id", "memory_key", "value",
      "importance", "score_hint", "access_count", "last_accessed_at", "expires_at",
      "source_message_id", "source", "created_at", "updated_at", "kind", "superseded_at", "superseded_by",
    ]);

    const byName = new Map(cols.map((c) => [c.column_name, c]));
    expect(byName.get("id")).toMatchObject({ data_type: "uuid", is_nullable: "NO" });
    expect(byName.get("id")?.column_default).toContain("gen_random_uuid()");
    expect(byName.get("scope_kind")).toMatchObject({ data_type: "text", is_nullable: "NO", column_default: "'company'::text" });
    expect(byName.get("scope_id")).toMatchObject({ data_type: "text", is_nullable: "NO", column_default: "''::text" });
    expect(byName.get("importance")).toMatchObject({ data_type: "text", is_nullable: "NO", column_default: "'normal'::text" });
    expect(byName.get("score_hint")).toMatchObject({ data_type: "real", is_nullable: "YES" });
    expect(byName.get("access_count")).toMatchObject({ data_type: "integer", is_nullable: "NO", column_default: "0" });
    expect(byName.get("last_accessed_at")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "NO", column_default: "now()" });
    expect(byName.get("expires_at")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "YES" });
    expect(byName.get("source_message_id")).toMatchObject({ data_type: "uuid", is_nullable: "YES" });
    expect(byName.get("source")).toMatchObject({ data_type: "text", is_nullable: "NO", column_default: "'agent'::text" });
    expect(byName.get("created_at")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "NO", column_default: "now()" });
    expect(byName.get("updated_at")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "NO", column_default: "now()" });
    expect(byName.get("kind")).toMatchObject({ data_type: "text", is_nullable: "NO", column_default: "'rule'::text" });
    expect(byName.get("superseded_at")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "YES" });
    expect(byName.get("superseded_by")).toMatchObject({ data_type: "uuid", is_nullable: "YES" });

    const indexes = await db.execute<{ tablename: string; indexname: string; indexdef: string }>(sql`
      SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename IN ('agents', 'agent_memory_facts')
    `);
    const idxByPair = new Map(indexes.map((i) => [`${i.tablename}/${i.indexname}`, i.indexdef]));
    for (const pair of [
      "agents/agents_company_id_id_uq",
      "agent_memory_facts/agent_memory_facts_active_scope_kind_key_uq",
      "agent_memory_facts/agent_memory_facts_active_recall_idx",
      "agent_memory_facts/idx_agent_memory_facts_recall",
      "agent_memory_facts/idx_agent_memory_facts_expiry",
    ]) expect(idxByPair.has(pair)).toBe(true);
    expect(idxByPair.has("agent_memory_facts/agent_memory_facts_scope_key_uq")).toBe(false);
    expect(idxByPair.get("agent_memory_facts/agent_memory_facts_active_scope_kind_key_uq")).toContain("WHERE (superseded_at IS NULL)");
    expect(idxByPair.get("agent_memory_facts/agent_memory_facts_active_recall_idx")).toContain("WHERE (superseded_at IS NULL)");
    expect(idxByPair.get("agent_memory_facts/idx_agent_memory_facts_expiry")).toContain("WHERE (expires_at IS NOT NULL)");

    for (const col of [
      agentMemoryFacts.id, agentMemoryFacts.scopeKind, agentMemoryFacts.scopeId,
      agentMemoryFacts.importance, agentMemoryFacts.accessCount, agentMemoryFacts.lastAccessedAt,
      agentMemoryFacts.source, agentMemoryFacts.createdAt, agentMemoryFacts.updatedAt, agentMemoryFacts.kind,
    ]) {
      expect(col.notNull).toBe(true);
      expect(col.hasDefault).toBe(true);
    }
  });

  it("blocks NULL scope_id (23502), accepts boundaries, and enforces all CHECK constraints (23514)", async () => {
    const base = { companyId: companyA, agentId: agentA, value: "val" };
    await expectPgErrorCode(
      db.insert(agentMemoryFacts).values({ ...base, memoryKey: "null-scope", scopeId: null as unknown as string }),
      "23502",
    );

    const [boundary] = await db.insert(agentMemoryFacts).values({
      ...base, memoryKey: "k".repeat(200), scopeId: "s".repeat(200), scoreHint: 1_000_000, accessCount: 0,
    }).returning();
    expect(boundary.memoryKey.length).toBe(200);
    expect(boundary.scopeId.length).toBe(200);

    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...base, memoryKey: "bad-scope", scopeKind: "workspace" as unknown as "company" }), "23514");
    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...base, memoryKey: "bad-imp", importance: "urgent" as unknown as "normal" }), "23514");
    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...base, memoryKey: "bad-kind", kind: "policy" as unknown as "rule" }), "23514");
    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...base, memoryKey: "" }), "23514");
    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...base, memoryKey: "k".repeat(201) }), "23514");
    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...base, memoryKey: "big-scope", scopeId: "s".repeat(201) }), "23514");
    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...base, memoryKey: "neg-acc", accessCount: -1 }), "23514");
    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...base, memoryKey: "hi-score", scoreHint: 2_000_000 }), "23514");

    const [linkTarget] = await db.insert(agentMemoryFacts).values({ ...base, memoryKey: "link-target" }).returning();
    await expectPgErrorCode(
      db.insert(agentMemoryFacts).values({ ...base, memoryKey: "bad-supersede-link", supersededBy: linkTarget.id }),
      "23514",
    );

    for (const rawFloat of ["NaN", "Infinity", "-Infinity"]) {
      await expectPgErrorCode(
        db.execute(sql`INSERT INTO "agent_memory_facts" ("company_id", "agent_id", "memory_key", "value", "score_hint")
          VALUES (${companyA}, ${agentA}, ${`score-${rawFloat}`}, 'v', ${sql.raw(`'${rawFloat}'::real`)})`),
        "23514",
      );
    }
  });

  it("rejects cross-tenant (companyB, agentA) inserts via composite FK (23503)", async () => {
    await expectPgErrorCode(
      db.insert(agentMemoryFacts).values({ companyId: companyB, agentId: agentA, memoryKey: "x", value: "y" }),
      "23503",
    );
  });

  it("enforces defaults, active scope uniqueness (23505), DB-clock upsert, and all FK delete actions", async () => {
    const scopeA = { companyId: companyA, agentId: agentA, memoryKey: "fact-a" };
    const [inserted] = await db.insert(agentMemoryFacts).values({ ...scopeA, value: "v1" }).returning();
    expect(inserted).toMatchObject({
      scopeKind: "company", scopeId: "", kind: "rule", importance: "normal", accessCount: 0,
      expiresAt: null, source: "agent", supersededAt: null, supersededBy: null,
    });

    await expectPgErrorCode(db.insert(agentMemoryFacts).values({ ...scopeA, value: "dup" }), "23505");
    await db.insert(agentMemoryFacts).values({ companyId: companyB, agentId: agentB, scopeKind: "agent", scopeId: agentB, memoryKey: "agent-b-fact", value: "keep" });

    const [aged] = await db.update(agentMemoryFacts).set({ updatedAt: sql`now() - interval '5 minutes'` }).where(eq(agentMemoryFacts.id, inserted.id)).returning();
    const [upserted] = await db.insert(agentMemoryFacts).values({ ...scopeA, value: "v2" }).onConflictDoUpdate({
      target: [
        agentMemoryFacts.companyId, agentMemoryFacts.agentId, agentMemoryFacts.scopeKind,
        agentMemoryFacts.scopeId, agentMemoryFacts.kind, agentMemoryFacts.memoryKey,
      ],
      targetWhere: isNull(agentMemoryFacts.supersededAt),
      set: { value: sql`excluded.value`, accessCount: sql`${agentMemoryFacts.accessCount} + 1`, updatedAt: sql`now()` },
    }).returning();

    const rowsA = await db.select().from(agentMemoryFacts).where(and(eq(agentMemoryFacts.companyId, companyA), eq(agentMemoryFacts.agentId, agentA), eq(agentMemoryFacts.memoryKey, "fact-a")));
    expect(rowsA).toHaveLength(1);
    expect(upserted.value).toBe("v2");
    expect(upserted.accessCount).toBe(1);
    expect(upserted.updatedAt.getTime()).toBeGreaterThan(aged.updatedAt.getTime());

    await db.delete(agents).where(eq(agents.id, agentA));
    expect(await db.select().from(agentMemoryFacts).where(eq(agentMemoryFacts.agentId, agentA))).toHaveLength(0);
    expect(await db.select().from(agentMemoryFacts).where(and(eq(agentMemoryFacts.agentId, agentB), eq(agentMemoryFacts.scopeKind, "agent")))).toHaveLength(1);

    const fkActions = await db.execute<{ conname: string; confdeltype: string }>(sql`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conrelid = 'public.agent_memory_facts'::regclass AND contype = 'f'
    `);
    expect(fkActions).toHaveLength(3);
    expect(fkActions.filter((r) => r.confdeltype === "c")).toHaveLength(2);
    expect(fkActions.find((r) => r.conname === "agent_memory_facts_superseded_by_fkey")?.confdeltype).toBe("n");

    const rollbackSentinel = new Error("rollback_company_cascade_probe");
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql`ALTER TABLE "agents" DROP CONSTRAINT "agents_company_id_companies_id_fk"`);
      await tx.delete(companies).where(eq(companies.id, companyB));
      expect(await tx.select().from(agentMemoryFacts).where(eq(agentMemoryFacts.companyId, companyB))).toHaveLength(0);
      throw rollbackSentinel;
    })).rejects.toThrow(rollbackSentinel);
  });
});
