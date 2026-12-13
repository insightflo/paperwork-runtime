import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collabChannels, collabMessages, collabThreads, companies, createDb, type Db } from "@paperwork/db";
import { HttpError } from "../errors.js";
import {
  buildSnippet,
  MAX_COLLAB_SEARCH_TOKENS,
  MAX_SNIPPET_CHARS,
  parseCollabSearchQuery,
  searchCollabMessages,
  tokenizeCollabSearchQuery,
} from "../services/collab-message-search.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const [companyA, companyB, chA1, chA2, chB1, thA1, thA1b, thA2, thB1] = Array.from({ length: 9 }, () => randomUUID());
const migrationsDirUrl = new URL("../../../packages/db/src/migrations/", import.meta.url);
const sql0161Url = new URL("0161_collab_messages_fts_idx.sql", migrationsDirUrl);
const journalUrl = new URL("meta/_journal.json", migrationsDirUrl);

async function insertMessage(opts: {
  companyId: string;
  channelId: string;
  threadId: string;
  body: string;
  ageHours?: number;
}) {
  const id = randomUUID();
  await db.insert(collabMessages).values({
    id,
    companyId: opts.companyId,
    channelId: opts.channelId,
    threadId: opts.threadId,
    authorType: "agent",
    authorId: "agent-test",
    actionKind: "message",
    body: opts.body,
    createdAt: opts.ageHours ? sql`now() - make_interval(hours => ${opts.ageHours})` : undefined,
  });
  return id;
}

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("cms-0161-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: companyA, name: "Search Co A", issuePrefix: "SRCA" },
    { id: companyB, name: "Search Co B", issuePrefix: "SRCB" },
  ]);
  await db.insert(collabChannels).values([
    { id: chA1, companyId: companyA, slug: "eng-a1", name: "Eng A1" },
    { id: chA2, companyId: companyA, slug: "eng-a2", name: "Eng A2" },
    { id: chB1, companyId: companyB, slug: "eng-b1", name: "Eng B1" },
  ]);
  await db.insert(collabThreads).values([
    { id: thA1, companyId: companyA, channelId: chA1, title: "Thread A1" },
    { id: thA1b, companyId: companyA, channelId: chA1, title: "Thread A1b" },
    { id: thA2, companyId: companyA, channelId: chA2, title: "Thread A2" },
    { id: thB1, companyId: companyB, channelId: chB1, title: "Thread B1" },
  ]);
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

describe("0161_collab_messages_fts_idx & searchCollabMessages", () => {
  it("applies 0161 on startup before replay, keeps _journal.json monotonic, and replays 2x cleanly", async () => {
    const [rawJournal, migrationSql, dirEntries] = await Promise.all([
      readFile(journalUrl, "utf8"),
      readFile(sql0161Url, "utf8"),
      readdir(migrationsDirUrl),
    ]);
    const journal = JSON.parse(rawJournal) as {
      entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
    };
    const sqlFileCount = dirEntries.filter((f) => f.endsWith(".sql")).length;
    const hash0161 = createHash("sha256").update(migrationSql).digest("hex");

    const preIndexes = await db.execute<{ indexname: string; indexdef: string }>(sql`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'collab_messages' AND indexname = 'idx_collab_messages_fts'
    `);
    expect(preIndexes).toHaveLength(1);
    expect(preIndexes[0].indexdef.toLowerCase()).toContain("using gin");

    const [migCount] = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`,
    );
    expect(migCount?.count).toBe(sqlFileCount);
    const applied0161 = await db.execute<{ hash: string }>(
      sql`SELECT hash FROM drizzle.__drizzle_migrations WHERE hash = ${hash0161}`,
    );
    expect(applied0161).toHaveLength(1);

    expect(new Set(journal.entries.map((e) => e.idx)).size).toBe(journal.entries.length);
    const e160 = journal.entries.find((e) => e.idx === 160);
    const e161 = journal.entries.find((e) => e.idx === 161);
    expect(e160?.tag).toBe("0160_agent_memory_facts");
    expect(e161).toEqual({
      idx: 161,
      version: e160?.version,
      when: 1797500000000,
      tag: "0161_collab_messages_fts_idx",
      breakpoints: true,
    });
    expect(e161 && e160 ? e161.when > e160.when : false).toBe(true);

    await db.execute(sql.raw(migrationSql));
    await db.execute(sql.raw(migrationSql));
  });

  it("uses GIN index idx_collab_messages_fts in EXPLAIN (FORMAT JSON) for exact Phase 1 expression", async () => {
    for (let i = 0; i < 4; i++) {
      await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: `explainplancheck message ${i}` });
    }
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      return tx.execute(
        sql`EXPLAIN (FORMAT JSON) SELECT id FROM collab_messages WHERE to_tsvector('simple', coalesce("body", '')) @@ plainto_tsquery('simple', 'explainplancheck')`,
      );
    });
    expect(JSON.stringify(plan)).toContain("idx_collab_messages_fts");
  });

  it("handles Phase 1 FTS, Phase 2 Korean & metacharacter escaped ILIKE, bounded snippets, and token cap", async () => {
    const longBody = `${"prefix ".repeat(45)}hyperiondeploy verification completed ${"suffix ".repeat(45)}`;
    const ftsId = await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: longBody });
    const koId = await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "오늘 초미세먼지경보 발령 안내" });
    const pctHit = await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "rate 100% ok" });
    await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "rate 1000 ok" });
    const undHit = await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "code foo_bar ready" });
    await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "code fooXbar ready" });
    const bslHit = await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "path a\\b saved" });
    await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "path ab saved" });

    const ftsHits = await searchCollabMessages(db, companyA, { q: "hyperiondeploy verification" });
    expect(ftsHits.map((h) => h.id)).toEqual([ftsId]);
    expect(ftsHits[0].matchSource).toBe("fts");
    expect(ftsHits[0].snippet.length).toBeLessThanOrEqual(MAX_SNIPPET_CHARS);
    expect(ftsHits[0].snippet).toContain("hyperiondeploy");

    const koHits = await searchCollabMessages(db, companyA, { q: "미세먼지" });
    expect(koHits.map((h) => h.id)).toEqual([koId]);
    expect(koHits[0].matchSource).toBe("ilike");

    expect((await searchCollabMessages(db, companyA, { q: "100%" })).map((h) => h.id)).toEqual([pctHit]);
    expect((await searchCollabMessages(db, companyA, { q: "foo_bar" })).map((h) => h.id)).toEqual([undHit]);
    expect((await searchCollabMessages(db, companyA, { q: "a\\b" })).map((h) => h.id)).toEqual([bslHit]);

    expect(tokenizeCollabSearchQuery("T1 t1 t2 t3 t4 t5 t6 t7 t8 t9 t10")).toEqual([
      "T1", "t2", "t3", "t4", "t5", "t6", "t7", "t8",
    ]);
    expect(tokenizeCollabSearchQuery("a b c d e f g h i j")).toHaveLength(MAX_COLLAB_SEARCH_TOKENS);
    const fallbackSnippet = buildSnippet(`  alpha\n\tbeta ${"z".repeat(300)}`, ["nonexistent"]);
    expect(fallbackSnippet.startsWith("alpha beta")).toBe(true);
    expect(fallbackSnippet.length).toBeLessThanOrEqual(MAX_SNIPPET_CHARS);
  });

  it("enforces tenant isolation, allowedChannelIds, channel/thread filters, and DB-clock sinceHours in both phases", async () => {
    const a1Recent = await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "isoltoken 초격리키워드 a1" });
    const a1OtherTh = await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1b, body: "isoltoken 초격리키워드 a1b" });
    const a2Msg = await insertMessage({ companyId: companyA, channelId: chA2, threadId: thA2, body: "isoltoken 초격리키워드 a2" });
    const a1Old = await insertMessage({ companyId: companyA, channelId: chA1, threadId: thA1, body: "isoltoken 초격리키워드 old", ageHours: 48 });
    await insertMessage({ companyId: companyB, channelId: chB1, threadId: thB1, body: "isoltoken 초격리키워드 companyB" });

    for (const q of ["isoltoken", "격리키워드"]) {
      const allA = await searchCollabMessages(db, companyA, { q });
      expect(new Set(allA.map((h) => h.id))).toEqual(new Set([a1Recent, a1OtherTh, a2Msg, a1Old]));

      expect(await searchCollabMessages(db, companyA, { q, allowedChannelIds: [] })).toEqual([]);

      const onlyChA1 = await searchCollabMessages(db, companyA, { q, allowedChannelIds: [chA1] });
      expect(new Set(onlyChA1.map((h) => h.id))).toEqual(new Set([a1Recent, a1OtherTh, a1Old]));

      const onlyThA1Recent = await searchCollabMessages(db, companyA, { q, channelId: chA1, threadId: thA1, sinceHours: 24 });
      expect(onlyThA1Recent.map((h) => h.id)).toEqual([a1Recent]);
    }
  });

  it("fails closed with 400 on invalid q, limit, and sinceHours in parser and service", async () => {
    expect(parseCollabSearchQuery({ q: "  hello  " })).toEqual({ q: "hello", limit: 20, sinceHours: undefined, channelId: undefined, threadId: undefined });
    expect(parseCollabSearchQuery({ q: "hello", limit: "10", sinceHours: "24" })).toEqual({ q: "hello", limit: 10, sinceHours: 24, channelId: undefined, threadId: undefined });
    const badInputs: Array<Record<string, unknown>> = [
      { q: "" },
      { q: "a" },
      { q: "   " },
      { q: "x".repeat(501) },
      { q: "valid", limit: 0 },
      { q: "valid", limit: 101 },
      { q: "valid", limit: 1.5 },
      { q: "valid", limit: "abc" },
      { q: "valid", limit: ["5", "6"] },
      { q: "valid", sinceHours: 0 },
      { q: "valid", sinceHours: 8761 },
      { q: "valid", sinceHours: "bad" },
    ];
    for (const raw of badInputs) {
      let parseErr: unknown;
      try {
        parseCollabSearchQuery(raw);
      } catch (err) {
        parseErr = err;
      }
      expect(parseErr).toBeInstanceOf(HttpError);
      expect((parseErr as HttpError).status).toBe(400);

      let svcErr: unknown;
      try {
        await searchCollabMessages(db, companyA, raw as never);
      } catch (err) {
        svcErr = err;
      }
      expect(svcErr).toBeInstanceOf(HttpError);
      expect((svcErr as HttpError).status).toBe(400);
    }
  });
});
