import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  MISSION_FINDING_SUPPRESSION_ACTOR_TYPES,
  missionFindingSuppressions,
  missions,
} from "@paperwork/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const [companyA, companyB, agentA, agentB, missionA, missionB] = Array.from({ length: 6 }, () => randomUUID());
const migrationsDirUrl = new URL("../../../packages/db/src/migrations/", import.meta.url);
const sql0159Url = new URL("0159_mission_finding_suppressions.sql", migrationsDirUrl);
const journalUrl = new URL("meta/_journal.json", migrationsDirUrl);

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("mfs-0159-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: companyA, name: "Suppression Co A", issuePrefix: "SUPA" },
    { id: companyB, name: "Suppression Co B", issuePrefix: "SUPB" },
  ]);
  await db.insert(agents).values([
    { id: agentA, companyId: companyA, name: "Agent A" },
    { id: agentB, companyId: companyB, name: "Agent B" },
  ]);
  await db.insert(missions).values([
    { id: missionA, companyId: companyA, ownerAgentId: agentA, title: "Mission A" },
    { id: missionB, companyId: companyB, ownerAgentId: agentB, title: "Mission B" },
  ]);
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

async function replay0159(migrationSql: string) {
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

describe("0159_mission_finding_suppressions schema & constraints", () => {
  it("applies 0159 on startup before replay, keeps _journal.json monotonic, and replays 2x cleanly", async () => {
    const [rawJournal, migrationSql, dirEntries] = await Promise.all([
      readFile(journalUrl, "utf8"),
      readFile(sql0159Url, "utf8"),
      readdir(migrationsDirUrl),
    ]);
    const journal = JSON.parse(rawJournal) as {
      entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
    };
    const sqlFileCount = dirEntries.filter((f) => f.endsWith(".sql")).length;
    const hash0159 = createHash("sha256").update(migrationSql).digest("hex");

    const [reg] = await db.execute<{ regclass: string | null }>(
      sql`SELECT to_regclass('public.mission_finding_suppressions') AS regclass`,
    );
    expect(reg?.regclass).toBe("mission_finding_suppressions");

    const [migCount] = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`,
    );
    expect(migCount?.count).toBe(sqlFileCount);
    expect(migCount?.count).toBeGreaterThanOrEqual(journal.entries.length);

    const applied0159 = await db.execute<{ hash: string }>(
      sql`SELECT hash FROM drizzle.__drizzle_migrations WHERE hash = ${hash0159}`,
    );
    expect(applied0159).toHaveLength(1);

    const e158 = journal.entries.find((e) => e.idx === 158);
    const e159 = journal.entries.find((e) => e.idx === 159);
    expect(e158?.tag).toBe("0158_mcp_gateway_connections");
    expect(e159).toEqual({
      idx: 159,
      version: "7",
      when: 1797400000000,
      tag: "0159_mission_finding_suppressions",
      breakpoints: true,
    });
    expect(e159 && e158 ? e159.when > e158.when : false).toBe(true);
    expect(MISSION_FINDING_SUPPRESSION_ACTOR_TYPES).toEqual(["user", "agent", "system"]);

    await replay0159(migrationSql);
    await replay0159(migrationSql);
  });

  it("matches full column metadata, all 4 indexes with active partial predicate, and Drizzle column config", async () => {
    const cols = await db.execute<{
      column_name: string; data_type: string; is_nullable: string; column_default: string | null;
    }>(sql`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'mission_finding_suppressions'
      ORDER BY ordinal_position
    `);
    expect(cols.map((c) => c.column_name)).toEqual([
      "id", "company_id", "mission_id", "finding_code", "finding_key", "suppressed_until",
      "reason", "created_by_actor_type", "created_by_actor_id", "revoked_at", "created_at", "updated_at",
    ]);

    const byName = new Map(cols.map((c) => [c.column_name, c]));
    expect(byName.get("id")).toMatchObject({ data_type: "uuid", is_nullable: "NO" });
    expect(byName.get("id")?.column_default).toContain("gen_random_uuid()");
    expect(byName.get("finding_key")).toMatchObject({ data_type: "text", is_nullable: "NO", column_default: "''::text" });
    expect(byName.get("created_by_actor_type")).toMatchObject({ data_type: "text", is_nullable: "NO", column_default: "'system'::text" });
    expect(byName.get("suppressed_until")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "NO" });
    expect(byName.get("revoked_at")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "YES" });
    expect(byName.get("created_at")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "NO" });
    expect(byName.get("updated_at")).toMatchObject({ data_type: "timestamp with time zone", is_nullable: "NO" });

    const indexes = await db.execute<{ indexname: string; indexdef: string }>(sql`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename IN ('missions', 'mission_finding_suppressions')
    `);
    const idxByName = new Map(indexes.map((i) => [i.indexname, i.indexdef]));
    for (const name of [
      "missions_company_id_id_uq", "mission_finding_suppressions_scope_uq",
      "idx_mission_finding_suppressions_active", "idx_mission_finding_suppressions_expiry",
    ]) expect(idxByName.has(name)).toBe(true);
    expect(idxByName.get("idx_mission_finding_suppressions_active")).toContain("WHERE (revoked_at IS NULL)");

    for (const col of [
      missionFindingSuppressions.findingKey, missionFindingSuppressions.createdByActorType,
      missionFindingSuppressions.id, missionFindingSuppressions.createdAt, missionFindingSuppressions.updatedAt,
    ]) {
      expect(col.notNull).toBe(true);
      expect(col.hasDefault).toBe(true);
    }
  });

  it("blocks NULL finding_key (23502), accepts max-length boundaries, and enforces CHECK constraints (23514)", async () => {
    const base = { companyId: companyA, missionId: missionA, suppressedUntil: new Date(Date.now() + 3_600_000) };
    await expectPgErrorCode(
      db.insert(missionFindingSuppressions).values({ ...base, findingCode: "valid_code", findingKey: null as unknown as string }),
      "23502",
    );

    const [boundary] = await db.insert(missionFindingSuppressions)
      .values({ ...base, findingCode: "a".repeat(120), findingKey: "k".repeat(256) }).returning();
    expect(boundary.findingCode.length).toBe(120);
    expect(boundary.findingKey.length).toBe(256);

    for (const findingCode of ["", "BadUpper", "code:colon", "code-dash", "a".repeat(121)]) {
      await expectPgErrorCode(db.insert(missionFindingSuppressions).values({ ...base, findingCode }), "23514");
    }
    await expectPgErrorCode(
      db.insert(missionFindingSuppressions).values({ ...base, findingCode: "actor_check_probe", createdByActorType: "admin" as unknown as "system" }),
      "23514",
    );
    await expectPgErrorCode(
      db.insert(missionFindingSuppressions).values({ ...base, findingCode: "key_len_probe", findingKey: "k".repeat(257) }),
      "23514",
    );
  });

  it("rejects cross-tenant (companyB, missionA) inserts via composite FK (23503)", async () => {
    await expectPgErrorCode(
      db.insert(missionFindingSuppressions).values({
        companyId: companyB, missionId: missionA, findingCode: "cross_tenant_probe", suppressedUntil: new Date(Date.now() + 3_600_000),
      }),
      "23503",
    );
  });

  it("enforces defaults, scope uniqueness (23505), soft-revoke filtering, DB-clock upsert, and mission cascade", async () => {
    const suppressedUntil = new Date(Date.now() + 3_600_000);
    const scopeA = { companyId: companyA, missionId: missionA, findingCode: "dispatch_missing_step" };
    const [inserted] = await db.insert(missionFindingSuppressions).values({ ...scopeA, suppressedUntil }).returning();
    expect(inserted.findingKey).toBe("");
    expect(inserted.createdByActorType).toBe("system");
    expect(inserted.revokedAt).toBeNull();

    await expectPgErrorCode(db.insert(missionFindingSuppressions).values({ ...scopeA, suppressedUntil }), "23505");
    await db.insert(missionFindingSuppressions).values({ companyId: companyB, missionId: missionB, findingCode: "dispatch_missing_step", suppressedUntil });

    const [before] = await db.update(missionFindingSuppressions)
      .set({ revokedAt: sql`now()`, updatedAt: sql`now() - interval '5 minutes'` })
      .where(eq(missionFindingSuppressions.id, inserted.id)).returning();

    const activeWhileRevoked = await db.select().from(missionFindingSuppressions).where(and(
      eq(missionFindingSuppressions.companyId, companyA), eq(missionFindingSuppressions.missionId, missionA),
      eq(missionFindingSuppressions.findingCode, "dispatch_missing_step"), isNull(missionFindingSuppressions.revokedAt),
      gt(missionFindingSuppressions.suppressedUntil, sql`now()`),
    ));
    expect(activeWhileRevoked).toHaveLength(0);

    const [after] = await db.insert(missionFindingSuppressions)
      .values({ ...scopeA, suppressedUntil: new Date(Date.now() + 7_200_000) })
      .onConflictDoUpdate({
        target: [
          missionFindingSuppressions.companyId, missionFindingSuppressions.missionId,
          missionFindingSuppressions.findingCode, missionFindingSuppressions.findingKey,
        ],
        set: { suppressedUntil: sql`excluded.suppressed_until`, revokedAt: null, updatedAt: sql`now()` },
      }).returning();

    const matchingScope = await db.select().from(missionFindingSuppressions).where(and(
      eq(missionFindingSuppressions.companyId, companyA), eq(missionFindingSuppressions.missionId, missionA),
      eq(missionFindingSuppressions.findingCode, "dispatch_missing_step"), eq(missionFindingSuppressions.findingKey, ""),
    ));
    expect(matchingScope).toHaveLength(1);
    expect(after.revokedAt).toBeNull();
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());

    await db.delete(missions).where(eq(missions.id, missionA));
    expect(await db.select().from(missionFindingSuppressions).where(eq(missionFindingSuppressions.missionId, missionA))).toHaveLength(0);
    expect(await db.select().from(missionFindingSuppressions).where(eq(missionFindingSuppressions.missionId, missionB))).toHaveLength(1);
  });
});
