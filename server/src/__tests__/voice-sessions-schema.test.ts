import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collabChannels, collabThreads, companies, createDb, VOICE_SESSION_STATUSES, voiceSessions } from "@paperwork/db";
import { eq, sql } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const companyA = randomUUID();
const companyB = randomUUID();
let channelAId: string;
let threadAId: string;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("voice-sess-0156-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: companyA, name: "Voice Co A", issuePrefix: "VOICA" },
    { id: companyB, name: "Voice Co B", issuePrefix: "VOICB" },
  ]);
  const [chA] = await db.insert(collabChannels).values({ companyId: companyA, slug: "voice-lobby", name: "Voice Lobby" }).returning();
  channelAId = chA.id;
  const [thA] = await db.insert(collabThreads).values({ companyId: companyA, channelId: channelAId, title: "Standup" }).returning();
  threadAId = thA.id;
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

async function replay0156() {
  const migration = await readFile(new URL("../../../packages/db/src/migrations/0156_voice_sessions.sql", import.meta.url), "utf8");
  for (const stmt of migration.split("--> statement-breakpoint")) {
    if (stmt.trim()) await db.execute(sql.raw(stmt));
  }
}

function getPgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code ?? e?.cause?.code;
}

describe("0156_voice_sessions schema & constraints", () => {
  it("keeps _journal.json monotonic with 156 > 155 and replays 0156 idempotently", async () => {
    const raw = await readFile(new URL("../../../packages/db/src/migrations/meta/_journal.json", import.meta.url), "utf8");
    const journal = JSON.parse(raw) as { entries: Array<{ idx: number; when: number; tag: string }> };
    const e155 = journal.entries.find((e) => e.idx === 155);
    const e156 = journal.entries.find((e) => e.idx === 156);
    expect(e155).toBeDefined();
    expect(e156).toBeDefined();
    expect(e156!.tag).toBe("0156_voice_sessions");
    expect(e156!.when).toBeGreaterThan(e155!.when);

    await replay0156();
    await replay0156();
    const cols = await db.execute(sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'voice_sessions'
    `);
    expect(cols.length).toBeGreaterThanOrEqual(21);
    expect(VOICE_SESSION_STATUSES).toEqual(["active", "completed", "failed", "cancelled"]);
  });

  it("rejects half-null channel/thread pairs, cross-company thread FK, and invalid status", async () => {
    const base = { companyId: companyA, initiatedByUserId: "user-1" };
    await expect(
      db.insert(voiceSessions).values({ ...base, roomName: "half-1", channelId: channelAId, threadId: null }),
    ).rejects.toThrow();
    await expect(
      db.insert(voiceSessions).values({ ...base, roomName: "half-2", channelId: null, threadId: threadAId }),
    ).rejects.toThrow();
    await expect(
      db.insert(voiceSessions).values({
        companyId: companyB,
        initiatedByUserId: "user-2",
        roomName: "cross-tenant",
        channelId: channelAId,
        threadId: threadAId,
      }),
    ).rejects.toThrow();
    await expect(
      db.insert(voiceSessions).values({ ...base, roomName: "bad-status", status: "paused" as unknown as "active" }),
    ).rejects.toThrow();
  });

  it("enforces unique (company_id, room_name) and nulls (channel_id, thread_id) on thread delete", async () => {
    const [linked] = await db
      .insert(voiceSessions)
      .values({ companyId: companyA, channelId: channelAId, threadId: threadAId, initiatedByUserId: "user-1", roomName: "room-shared-name" })
      .returning();
    expect(linked.model).toBe("gpt-realtime");
    expect(linked.status).toBe("active");

    let dupErr: unknown = null;
    try {
      await db.insert(voiceSessions).values({ companyId: companyA, initiatedByUserId: "user-2", roomName: "room-shared-name" });
    } catch (err) {
      dupErr = err;
    }
    expect(getPgCode(dupErr)).toBe("23505");

    const [otherCompany] = await db
      .insert(voiceSessions)
      .values({ companyId: companyB, initiatedByUserId: "user-2", roomName: "room-shared-name" })
      .returning();
    expect(otherCompany.companyId).toBe(companyB);

    await db.delete(collabThreads).where(eq(collabThreads.id, threadAId));
    const [afterDelete] = await db.select().from(voiceSessions).where(eq(voiceSessions.id, linked.id));
    expect(afterDelete).toBeDefined();
    expect(afterDelete.companyId).toBe(companyA);
    expect(afterDelete.channelId).toBeNull();
    expect(afterDelete.threadId).toBeNull();
  });
});
