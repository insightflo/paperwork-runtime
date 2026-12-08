import { createECDH, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companySecrets, createDb } from "@paperwork/db";
import { eq } from "drizzle-orm";
import { errorHandler } from "../middleware/error-handler.js";
import { webPushRoutes } from "../routes/web-push.js";
import {
  assertSafeWebPushDispatchHost, buildVapidAuthHeader, deriveVapidPublicKey, encryptWebPushPayload,
  generateVapidKeyPair, isPrivateOrReservedIp, isSafeWebPushEndpoint,
} from "../services/web-push-crypto.js";
import { shouldDeliverPush, webPushService } from "../services/web-push.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const companyA = randomUUID();
const companyB = randomUUID();

function makeBrowserKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

function makeApp(actor: { type: "none" | "board" | "agent"; userId?: string; companyIds?: string[]; isInstanceAdmin?: boolean; agentId?: string; companyId?: string }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: unknown }).actor = actor;
    next();
  });
  app.use("/api", webPushRoutes(db));
  app.use(errorHandler);
  return app;
}

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("web-push-2d2-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: companyA, name: "Push Co A", issuePrefix: "WPushA" },
    { id: companyB, name: "Push Co B", issuePrefix: "WPushB" },
  ]);
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

describe("BOT-2d2 Web Push crypto, VAPID secrets, isolation & mute dispatch", () => {
  it("validates HTTPS/443/SSRF endpoints and encrypts RFC 8291/8292 payloads", () => {
    expect(isSafeWebPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(isSafeWebPushEndpoint("https://fcm.googleapis.com:443/fcm/send/abc")).toBe(true);
    for (const bad of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://user:pass@fcm.googleapis.com/a",
      "https://localhost/push",
      "https://127.0.0.1/push",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/push",
      "https://[0:0:0:0:0:0:0:1]/push",
      "https://[::ffff:10.0.0.1]/push",
      "https://[0:0:0:0:0:ffff:127.0.0.1]/push",
      "https://[::0:ffff:7f00:1]/push",
      "https://[64:ff9b::127.0.0.1]/push",
      "https://[2001:db8::1]/push",
      "https://192.0.0.1/push",
      "https://192.0.2.1/push",
      "https://198.51.100.1/push",
      "https://203.0.113.1/push",
      "https://redis/push",
      "https://svc.internal/push",
    ]) {
      expect(isSafeWebPushEndpoint(bad)).toBe(false);
    }
    expect(isPrivateOrReservedIp("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isPrivateOrReservedIp("0:0:0:0:0:ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("::0:ffff:7f00:1")).toBe(true);
    expect(isPrivateOrReservedIp("fe80::1%eth0")).toBe(true);
    expect(isPrivateOrReservedIp("2606:4700:4700::1111")).toBe(false);
    expect(isSafeWebPushEndpoint("https://[2606:4700:4700::1111]/push")).toBe(true);
    const vapid = generateVapidKeyPair();
    expect(deriveVapidPublicKey(vapid.privateKey)).toBe(vapid.publicKey);
    // Guard against OpenSSL BN_bn2bin stripping leading 0x00 bytes from 32-byte P-256 private scalars.
    for (let i = 0; i < 64; i += 1) {
      const pair = generateVapidKeyPair();
      expect(Buffer.from(pair.privateKey, "base64url")).toHaveLength(32);
      expect(deriveVapidPublicKey(pair.privateKey)).toBe(pair.publicKey);
    }
    const leadingZeroScalar = Buffer.concat([Buffer.from([0x00]), randomBytes(31)]).toString("base64url");
    expect(deriveVapidPublicKey(leadingZeroScalar)).toBeTruthy();
    const authHeader = buildVapidAuthHeader({
      endpoint: "https://fcm.googleapis.com/fcm/send/test",
      subject: "mailto:ops@paperwork.local",
      publicKey: vapid.publicKey,
      privateKey: vapid.privateKey,
    });
    expect(authHeader).toMatch(/^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+, k=/);
    const browser = makeBrowserKeys();
    const enc = encryptWebPushPayload({
      payload: JSON.stringify({ title: "Ping", body: "Hello" }),
      userPublicKey: browser.p256dh,
      userAuth: browser.auth,
    });
    expect(enc.contentEncoding).toBe("aes128gcm");
    expect(enc.body.length).toBeGreaterThan(86);
  });

  it("persists per-company VAPID keys in company_secrets without concurrent split-brain or private leak", async () => {
    const svc = webPushService(db);
    const [k1, k2, kOther] = await Promise.all([
      svc.getCompanyVapidPublicKey(companyA, { userId: "user-1" }),
      svc.getCompanyVapidPublicKey(companyA, { userId: "user-2" }),
      svc.getCompanyVapidPublicKey(companyB, { userId: "user-1" }),
    ]);
    expect(k1.publicKey).toBe(k2.publicKey);
    expect(k1.publicKey).not.toBe(kOther.publicKey);
    const secretRows = await db.select().from(companySecrets).where(eq(companySecrets.companyId, companyA));
    const names = secretRows.map((r) => r.name).sort();
    expect(names).toEqual(["web_push_vapid_private_key", "web_push_vapid_public_key"]);
  });

  it("enforces shared-browser 409 conflict, mute/level filtering, DNS-rebinding block, and 410 auto-revoke", async () => {
    const svc = webPushService(db);
    const keysA = makeBrowserKeys();
    const keysB = makeBrowserKeys();
    const sharedUrl = "https://fcm.googleapis.com/fcm/send/shared-endpoint-1";
    const subA = await svc.upsertSubscription(companyA, "user-a", {
      endpoint: sharedUrl, ...keysA, notificationLevel: "mentions",
    });
    expect(subA).not.toHaveProperty("p256dh");
    expect(subA).not.toHaveProperty("auth");

    // Different user in same company gets 409 without revoking user-a.
    await expect(
      svc.upsertSubscription(companyA, "user-b", { endpoint: sharedUrl, ...keysB }),
    ).rejects.toMatchObject({ status: 409 });

    // Muted & mentions filtering.
    const now = new Date("2026-12-08T10:00:00Z");
    expect(shouldDeliverPush({ notificationLevel: "muted", mutedUntil: null, revokedAt: null }, { isMention: true }, now)).toBe(false);
    expect(shouldDeliverPush({ notificationLevel: "all", mutedUntil: new Date("2026-12-08T11:00:00Z"), revokedAt: null }, { isMention: true }, now)).toBe(false);
    expect(shouldDeliverPush({ notificationLevel: "mentions", mutedUntil: null, revokedAt: null }, { isMention: false }, now)).toBe(false);
    expect(shouldDeliverPush({ notificationLevel: "mentions", mutedUntil: null, revokedAt: null }, { isMention: true }, now)).toBe(true);

    // DNS rebinding to private IP blocks outbound fetch completely.
    let fetchCount = 0;
    const blocked = await svc.dispatchPushToUsers(companyA, ["user-a"], { title: "Hi" }, {
      isMention: true,
      lookupFn: async () => [{ address: "127.0.0.1" }],
      fetchImpl: (async () => { fetchCount += 1; return new Response(null, { status: 201 }); }) as typeof fetch,
    });
    expect(fetchCount).toBe(0);
    expect(blocked).toMatchObject({ attempted: 1, delivered: 0, failed: 1 });

    // Public IP + 201 delivers encrypted payload; 410 auto-revokes subscription.
    const seenHeaders: Array<Record<string, string>> = [];
    const ok = await svc.dispatchPushToUsers(companyA, ["user-a"], { title: "Mention!" }, {
      isMention: true,
      lookupFn: async () => [{ address: "142.250.72.10" }],
      fetchImpl: (async (_url, init) => {
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
        expect(init?.redirect).toBe("error");
        return new Response(null, { status: 201 });
      }) as typeof fetch,
    });
    expect(ok).toMatchObject({ attempted: 1, delivered: 1, revoked: 0, failed: 0 });
    expect(seenHeaders[0]?.["Content-Encoding"]).toBe("aes128gcm");
    expect(seenHeaders[0]?.Authorization).toMatch(/^vapid t=/);

    const gone = await svc.dispatchPushToUsers(companyA, ["user-a"], { title: "Expired" }, {
      isMention: true,
      lookupFn: async () => [{ address: "142.250.72.10" }],
      fetchImpl: (async () => new Response(null, { status: 410 })) as typeof fetch,
    });
    expect(gone).toMatchObject({ attempted: 1, delivered: 0, revoked: 1 });
    expect(await svc.listUserSubscriptions(companyA, "user-a")).toHaveLength(0);

    // After user-a is revoked, user-b can claim the shared endpoint cleanly.
    const subB = await svc.upsertSubscription(companyA, "user-b", {
      endpoint: sharedUrl, ...keysB, notificationLevel: "all",
    });
    expect(subB.userId).toBe("user-b");

    // Concurrent cross-user subscribe race on the same endpoint must yield 1 success + 1 409 Conflict (never 500).
    const raceUrl = "https://fcm.googleapis.com/fcm/send/concurrent-race-endpoint";
    const race = await Promise.allSettled([
      svc.upsertSubscription(companyA, "race-u1", { endpoint: raceUrl, ...makeBrowserKeys(), notificationLevel: "all" }),
      svc.upsertSubscription(companyA, "race-u2", { endpoint: raceUrl, ...makeBrowserKeys(), notificationLevel: "all" }),
    ]);
    const okRace = race.filter((r) => r.status === "fulfilled");
    const errRace = race.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(okRace).toHaveLength(1);
    expect(errRace).toHaveLength(1);
    expect((errRace[0]?.reason as { status?: number })?.status).toBe(409);

    // Pinned IP resolution returns all deduplicated verified IPs in order and bounded-concurrency batch handles mixed 201/410/500 cleanly.
    const pinned = await assertSafeWebPushDispatchHost("https://fcm.googleapis.com/fcm/send/pin-1", async () => [{ address: "142.250.72.10" }]);
    expect(pinned.pinnedIp).toBe("142.250.72.10");
    expect(pinned.pinnedIps).toEqual(["142.250.72.10"]);
    expect(pinned.family).toBe(4);
    const pinnedMulti = await assertSafeWebPushDispatchHost("https://fcm.googleapis.com./fcm/send/pin-2", async () => [
      { address: "2606:4700:4700::1111" }, { address: "142.250.72.10" }, { address: "142.250.72.10" },
    ]);
    expect(pinnedMulti).toMatchObject({ pinnedIp: "2606:4700:4700::1111", pinnedIps: ["2606:4700:4700::1111", "142.250.72.10"], family: 6 });
    await expect(
      assertSafeWebPushDispatchHost("https://fcm.googleapis.com/fcm/send/pin-bad", async () => [{ address: "0:0:0:0:0:ffff:127.0.0.1" }]),
    ).rejects.toThrow("unsafe_web_push_resolved_ip");

    await svc.upsertSubscription(companyA, "batch-u1", { endpoint: "https://fcm.googleapis.com/fcm/send/b1", ...makeBrowserKeys(), notificationLevel: "all" });
    await svc.upsertSubscription(companyA, "batch-u2", { endpoint: "https://fcm.googleapis.com/fcm/send/b2", ...makeBrowserKeys(), notificationLevel: "all" });
    await svc.upsertSubscription(companyA, "batch-u3", { endpoint: "https://fcm.googleapis.com/fcm/send/b3", ...makeBrowserKeys(), notificationLevel: "all" });
    const batch = await svc.dispatchPushToUsers(companyA, ["batch-u1", "batch-u2", "batch-u3"], { title: "Batch" }, {
      lookupFn: async () => [{ address: "142.250.72.10" }],
      fetchImpl: (async (targetUrl) => {
        const u = String(targetUrl);
        if (u.endsWith("/b1")) return new Response(null, { status: 201 });
        if (u.endsWith("/b2")) return new Response(null, { status: 410 });
        return new Response(null, { status: 503 });
      }) as typeof fetch,
    });
    expect(batch).toMatchObject({ attempted: 3, delivered: 1, revoked: 1, failed: 1 });
    expect(await svc.listUserSubscriptions(companyA, "batch-u2")).toHaveLength(0);

    // Transient failure in delivered batch DB update must not throw or prevent revoked batch update.
    await svc.upsertSubscription(companyA, "resilient-u1", { endpoint: "https://fcm.googleapis.com/fcm/send/r1", ...makeBrowserKeys(), notificationLevel: "all" });
    await svc.upsertSubscription(companyA, "resilient-u2", { endpoint: "https://fcm.googleapis.com/fcm/send/r2", ...makeBrowserKeys(), notificationLevel: "all" });
    const origUpdate = db.update.bind(db);
    let updateCall = 0;
    const updateSpy = vi.spyOn(db, "update").mockImplementation(((...args: Parameters<typeof db.update>) => {
      updateCall += 1;
      if (updateCall === 1) throw new Error("transient_db_write_error");
      return origUpdate(...args);
    }) as typeof db.update);
    try {
      const resilient = await svc.dispatchPushToUsers(companyA, ["resilient-u1", "resilient-u2"], { title: "Resilient" }, {
        lookupFn: async () => [{ address: "142.250.72.10" }],
        fetchImpl: (async (targetUrl) => new Response(null, { status: String(targetUrl).endsWith("/r1") ? 201 : 410 })) as typeof fetch,
      });
      expect(resilient).toMatchObject({ attempted: 2, delivered: 1, revoked: 1, failed: 0 });
    } finally {
      updateSpy.mockRestore();
    }
    expect(await svc.listUserSubscriptions(companyA, "resilient-u2")).toHaveLength(0);
  });

  it("enforces authz (401 unauth, 403 agent, user isolation) across push HTTP routes", async () => {
    const unauth = makeApp({ type: "none" });
    await request(unauth).get(`/api/companies/${companyA}/push/vapid-public-key`).expect(401);

    const agent = makeApp({ type: "agent", agentId: randomUUID(), companyId: companyA });
    await request(agent).get(`/api/companies/${companyA}/push/vapid-public-key`).expect(403);

    const boardA = makeApp({ type: "board", userId: "route-u1", companyIds: [companyA] });
    const boardB = makeApp({ type: "board", userId: "route-u2", companyIds: [companyA] });
    const vapidRes = await request(boardA).get(`/api/companies/${companyA}/push/vapid-public-key`).expect(200);
    expect(typeof vapidRes.body.publicKey).toBe("string");
    expect(vapidRes.body.privateKey).toBeUndefined();

    const keys = makeBrowserKeys();
    const created = await request(boardA)
      .post(`/api/companies/${companyA}/push/subscriptions`)
      .send({ endpoint: "https://updates.push.services.mozilla.com/wpush/v2/u1", ...keys, notificationLevel: "all" })
      .expect(201);
    expect(created.body.p256dh).toBeUndefined();

    // User 2 cannot patch or delete User 1's subscription.
    await request(boardB)
      .patch(`/api/companies/${companyA}/push/subscriptions/${created.body.id}`)
      .send({ notificationLevel: "muted" })
      .expect(404);
    await request(boardB)
      .delete(`/api/companies/${companyA}/push/subscriptions/${created.body.id}`)
      .expect(404);

    // User 1 updates & deletes cleanly.
    const patched = await request(boardA)
      .patch(`/api/companies/${companyA}/push/subscriptions/${created.body.id}`)
      .send({ notificationLevel: "muted" })
      .expect(200);
    expect(patched.body.notificationLevel).toBe("muted");
    await request(boardA)
      .delete(`/api/companies/${companyA}/push/subscriptions/${created.body.id}`)
      .expect(200);
  });
});
