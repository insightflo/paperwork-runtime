import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, userPushSubscriptions } from "@paperwork/db";
import { and, eq, sql } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const companyA = randomUUID();
const companyB = randomUUID();

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("push-sub-0153-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: companyA, name: "Push Co A", issuePrefix: "PUSHA" },
    { id: companyB, name: "Push Co B", issuePrefix: "PUSHB" },
  ]);
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

async function replay0153() {
  const migration = await readFile(
    new URL("../../../packages/db/src/migrations/0153_user_push_subscriptions.sql", import.meta.url),
    "utf8",
  );
  for (const stmt of migration.split("--> statement-breakpoint")) {
    if (stmt.trim()) await db.execute(sql.raw(stmt));
  }
}

describe("0153_user_push_subscriptions schema & constraints", () => {
  it("replays 0153 migration twice idempotently", async () => {
    await replay0153();
    await replay0153();
    const cols = await db.execute(sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_push_subscriptions'
    `);
    expect(cols.length).toBeGreaterThanOrEqual(13);
  });

  it("rejects non-HTTPS endpoints, >2048 char endpoints, blank fields, and invalid levels", async () => {
    const valid = {
      companyId: companyA,
      userId: "user-1",
      endpoint: "https://push.example.com/sub/valid-1",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQ",
      auth: "tBHItJI5svbpez7KI4CCXg",
      notificationLevel: "mentions" as const,
    };

    await expect(
      db.insert(userPushSubscriptions).values({ ...valid, endpoint: "http://insecure.example.com/1" }),
    ).rejects.toThrow();

    await expect(
      db.insert(userPushSubscriptions).values({ ...valid, endpoint: `https://push.example.com/${"a".repeat(2030)}` }),
    ).rejects.toThrow();

    await expect(
      db.insert(userPushSubscriptions).values({ ...valid, userId: "   ", endpoint: "https://push.example.com/blank-u" }),
    ).rejects.toThrow();

    await expect(
      db.insert(userPushSubscriptions).values({ ...valid, p256dh: "  ", endpoint: "https://push.example.com/blank-k" }),
    ).rejects.toThrow();

    await expect(
      db.insert(userPushSubscriptions).values({ ...valid, auth: "", endpoint: "https://push.example.com/blank-a" }),
    ).rejects.toThrow();

    await expect(
      db.insert(userPushSubscriptions).values({
        ...valid,
        endpoint: "https://push.example.com/bad-level",
        notificationLevel: "loud" as unknown as "all",
      }),
    ).rejects.toThrow();
  });

  it("enforces shared-browser cross-user active endpoint uniqueness and permits takeover after revoke", async () => {
    const sharedEndpoint = "https://fcm.googleapis.com/fcm/send/shared-browser-token";
    const [subA] = await db
      .insert(userPushSubscriptions)
      .values({
        companyId: companyA,
        userId: "user-alpha",
        endpoint: sharedEndpoint,
        p256dh: "key-alpha",
        auth: "auth-alpha",
        notificationLevel: "all",
      })
      .returning();
    expect(subA.notificationLevel).toBe("all");

    // Different user in the SAME company cannot claim the same active endpoint.
    let dupError: unknown = null;
    try {
      await db.insert(userPushSubscriptions).values({
        companyId: companyA,
        userId: "user-beta",
        endpoint: sharedEndpoint,
        p256dh: "key-beta",
        auth: "auth-beta",
      });
    } catch (err) {
      dupError = err;
    }
    expect(dupError).toBeTruthy();
    const pgCode = (dupError as { code?: string; cause?: { code?: string } })?.code
      ?? (dupError as { cause?: { code?: string } })?.cause?.code;
    expect(pgCode).toBe("23505");

    // Different company CAN hold an independent subscription for the same endpoint.
    const [subOtherCompany] = await db
      .insert(userPushSubscriptions)
      .values({
        companyId: companyB,
        userId: "user-beta",
        endpoint: sharedEndpoint,
        p256dh: "key-other",
        auth: "auth-other",
      })
      .returning();
    expect(subOtherCompany.companyId).toBe(companyB);

    // After user-alpha revokes in companyA, user-beta can take over cleanly.
    await db
      .update(userPushSubscriptions)
      .set({ revokedAt: new Date() })
      .where(and(eq(userPushSubscriptions.id, subA.id), eq(userPushSubscriptions.companyId, companyA)));

    const [subB] = await db
      .insert(userPushSubscriptions)
      .values({
        companyId: companyA,
        userId: "user-beta",
        endpoint: sharedEndpoint,
        p256dh: "key-beta-2",
        auth: "auth-beta-2",
        notificationLevel: "muted",
      })
      .returning();
    expect(subB.userId).toBe("user-beta");
    expect(subB.notificationLevel).toBe("muted");
  });
});
