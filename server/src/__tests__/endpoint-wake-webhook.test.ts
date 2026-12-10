import { createHmac, randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { channelConfigs, companies, companyMemberships, createDb } from "@paperwork/db";
import { endpointBotRoutes } from "../routes/endpoint-bots.js";
import { errorHandler } from "../middleware/error-handler.js";
import { secretService } from "../services/secrets.js";
import {
  resetWakeCooldownCacheForTests, triggerEndpointWakeWebhook, WAKE_WEBHOOK_CHANNEL_KIND,
} from "../services/endpoint-wake-webhook.js";
import {
  dispatchChannelMessageToEndpoint, dispatchChannelMessageToEndpointDb,
} from "../services/endpoint-channel-dispatch.js";
import * as webPushCrypto from "../services/web-push-crypto.js";
import { createEndpointBotPairingService } from "../services/endpoint-bot-pairing.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const board: Request["actor"] = { type: "board", source: "local_implicit" };
const folders = [{ path: "/work", mode: "rw" as const }];
const pairBody = { os: "linux", arch: "arm64", detectedClis: ["codex"] };
const wakePath = (c: string, d: string) => `/api/companies/${c}/endpoints/${d}/wake-webhook`;
const wakeTriggerPath = (c: string, d: string) => `/api/companies/${c}/endpoints/${d}/wake`;
const publicLookup = async () => [{ address: "93.184.216.34" }];

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let prefix = 0;

beforeAll(async () => {
  vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a".repeat(64));
  temp = await startEmbeddedPostgresTestDatabase("endpoint-wake-webhook-");
  db = createDb(temp.connectionString);
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); resetWakeCooldownCacheForTests(); });
afterAll(async () => { vi.unstubAllEnvs(); await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

function client(actor: Request["actor"] = board, database: ReturnType<typeof createDb> | undefined = db) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", endpointBotRoutes(undefined, undefined, database));
  app.use(errorHandler);
  return request(app);
}
async function seedCompany(members: Array<[string, string]> = []) {
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Wake Co", issuePrefix: `WK${prefix++}` });
  if (members.length) await db.insert(companyMemberships).values(
    members.map(([principalId, membershipRole]) => ({
      companyId, principalType: "user", principalId, status: "active", membershipRole,
    })),
  );
  return companyId;
}
async function pair(companyId: string, botName = "Desktop") {
  const issued = await client().post(`/api/companies/${companyId}/endpoints/pairing-codes`)
    .send({ botName, requestedFolders: folders });
  expect(issued.status).toBe(201);
  const paired = await client({ type: "none" }).post("/api/endpoints/pair").send({ code: issued.body.code, ...pairBody });
  expect(paired.status).toBe(201);
  return paired.body as { companyId: string; deviceId: string; botName: string; deviceToken: string };
}
function activityRows(companyId: string) {
  return db.execute(sql`SELECT action, entity_type AS "entityType", entity_id AS "entityId", details
    FROM activity_log WHERE company_id = ${companyId} ORDER BY created_at, id`);
}

describe("endpoint wake webhook (BOT-3b)", () => {
  it("isolates per-device configs in channel_configs across PUT and DELETE", async () => {
    const companyId = await seedCompany(), devA = await pair(companyId, "Desk-A"), devB = await pair(companyId, "Desk-B");
    const secretA = await secretService(db).create(companyId, {
      name: "wake_secret_a", provider: "local_encrypted", value: "sec-a-token",
    });

    await client().put(wakePath(companyId, devA.deviceId)).send({
      enabled: true, url: "https://hooks.example.com/wake-a", secretId: secretA.id, cooldownSec: 120,
    }).expect(200);
    await client().put(wakePath(companyId, devB.deviceId)).send({
      enabled: false, url: "https://hooks.example.com/wake-b", secretId: null, cooldownSec: 60,
    }).expect(200);

    expect((await client().get(wakePath(companyId, devA.deviceId)).expect(200)).body).toMatchObject({
      configured: true, enabled: true, url: "https://hooks.example.com/wake-a",
      secretId: secretA.id, hasSecret: true, cooldownSec: 120,
    });
    expect((await client().get(wakePath(companyId, devB.deviceId)).expect(200)).body).toMatchObject({
      configured: true, enabled: false, url: "https://hooks.example.com/wake-b",
      secretId: null, hasSecret: false, cooldownSec: 60,
    });

    const rows = await db.select().from(channelConfigs)
      .where(and(eq(channelConfigs.companyId, companyId), eq(channelConfigs.kind, WAKE_WEBHOOK_CHANNEL_KIND)));
    expect(rows).toHaveLength(1);

    expect((await client().delete(wakePath(companyId, devA.deviceId)).expect(200)).body).toEqual({ deleted: true });
    expect((await client().get(wakePath(companyId, devA.deviceId)).expect(200)).body)
      .toMatchObject({ configured: false, enabled: false, url: null, hasSecret: false });
    expect((await client().get(wakePath(companyId, devB.deviceId)).expect(200)).body)
      .toMatchObject({ configured: true, enabled: false, url: "https://hooks.example.com/wake-b", cooldownSec: 60 });
  });

  it("blocks unsafe SSRF URLs on PUT and DNS-rebinding private IPs on dispatch", async () => {
    const companyId = await seedCompany(), dev = await pair(companyId, "Guard-Bot");
    for (const url of [
      "http://hooks.example.com/wake", "https://localhost/wake", "https://127.0.0.1/wake",
      "https://169.254.169.254/latest/meta-data", "https://[::ffff:127.0.0.1]/wake", "https://example.com:8443/wake",
    ]) {
      expect((await client().put(wakePath(companyId, dev.deviceId)).send({ enabled: true, url })).status, url).toBe(400);
    }

    await client().put(wakePath(companyId, dev.deviceId))
      .send({ enabled: true, url: "https://hooks.example.com/wake" }).expect(200);
    const dispatchFn = vi.fn();
    const res = await triggerEndpointWakeWebhook(db, {
      companyId, deviceId: dev.deviceId, reason: "ssrf_test", actorId: null,
      lookupFn: async () => [{ address: "10.0.0.5" }], dispatchFn,
    });
    expect(res).toEqual({ triggered: false, reason: "ssrf_blocked" });
    expect(dispatchFn).not.toHaveBeenCalled();
    expect((await activityRows(companyId)).some((r) => r.action === "endpoint_wake_webhook.blocked_ssrf")).toBe(true);
  });

  it("signs payloads with HMAC-SHA256 from company_secrets and never leaks secret values", async () => {
    const companyId = await seedCompany(), dev = await pair(companyId, "Signed-Bot");
    const rawSecret = "whsec_do_not_expose_9f3a2c88";
    const secret = await secretService(db).create(companyId, {
      name: "wake_signing_key", provider: "local_encrypted", value: rawSecret,
    });

    await client().put(wakePath(companyId, dev.deviceId)).send({
      enabled: true, url: "https://hooks.example.com/wake", secretId: secret.id, cooldownSec: 60,
    }).expect(200);
    const fetched = await client().get(wakePath(companyId, dev.deviceId)).expect(200);
    expect(fetched.body).toMatchObject({ configured: true, hasSecret: true, secretId: secret.id });
    expect(JSON.stringify(fetched.body)).not.toContain(rawSecret);

    let sentHeaders: Record<string, string> = {}, sentBody = "";
    const dispatchFn = vi.fn(async (req: Parameters<typeof webPushCrypto.postPinnedWebPush>[0]) => {
      sentHeaders = req.headers;
      sentBody = req.body.toString("utf8");
      return { status: 202 };
    });

    const res = await triggerEndpointWakeWebhook(db, {
      companyId, deviceId: dev.deviceId, reason: "manual_test", actorId: "admin-1",
      nowMs: 1_700_000_000_000, lookupFn: publicLookup, dispatchFn,
    });
    expect(res).toEqual({ triggered: true, status: 202, reason: "ok" });
    const expected = createHmac("sha256", rawSecret).update(`1700000000.${sentBody}`).digest("hex");
    expect(sentHeaders["X-Paperwork-Wake-Signature"]).toBe(`t=1700000000,v1=${expected}`);
    expect(JSON.parse(sentBody)).toMatchObject({
      type: "endpoint_wake", companyId, deviceId: dev.deviceId, reason: "manual_test",
    });

    const rows = await activityRows(companyId);
    expect(JSON.stringify(rows)).not.toContain(rawSecret);
    expect(rows.some((r) => r.action === "endpoint_wake_webhook.triggered")).toBe(true);
  });

  it("enforces cooldownSec and the 10s manual-force guard", async () => {
    const companyId = await seedCompany(), dev = await pair(companyId, "Cooldown-Bot");
    await client().put(wakePath(companyId, dev.deviceId)).send({
      enabled: true, url: "https://hooks.example.com/wake", cooldownSec: 120,
    }).expect(200);

    const dispatchFn = vi.fn(async () => ({ status: 200 }));
    const t0 = 1_700_000_100_000;
    const run = (nowMs: number, force?: boolean) => triggerEndpointWakeWebhook(db, {
      companyId, deviceId: dev.deviceId, reason: force ? "manual_force" : "auto", actorId: null,
      force, nowMs, lookupFn: publicLookup, dispatchFn,
    });

    expect(await run(t0)).toEqual({ triggered: true, status: 200, reason: "ok" });
    expect(await run(t0 + 60_000)).toEqual({ triggered: false, reason: "cooldown" });
    expect(await run(t0 + 60_000, true)).toEqual({ triggered: true, status: 200, reason: "ok" });
    expect(await run(t0 + 65_000, true)).toEqual({ triggered: false, reason: "cooldown" });
    expect(await run(t0 + 70_000, true)).toEqual({ triggered: true, status: 200, reason: "ok" });
    expect(dispatchFn).toHaveBeenCalledTimes(3);
  });

  it("enforces admin RBAC on wake routes and handles optional db safely", async () => {
    const companyId = await seedCompany([["user-admin", "admin"], ["user-member", "member"], ["user-viewer", "viewer"]]);
    const dev = await pair(companyId, "Rbac-Bot");
    for (const userId of ["user-member", "user-viewer"]) {
      const actor: Request["actor"] = { type: "board", source: "session", userId, companyIds: [companyId] };
      expect((await client(actor).get(wakePath(companyId, dev.deviceId))).status).toBe(403);
      expect((await client(actor).put(wakePath(companyId, dev.deviceId))
        .send({ enabled: true, url: "https://hooks.example.com/wake" })).status).toBe(403);
      expect((await client(actor).delete(wakePath(companyId, dev.deviceId))).status).toBe(403);
      expect((await client(actor).post(wakeTriggerPath(companyId, dev.deviceId)).send({ force: true })).status).toBe(403);
    }

    const admin: Request["actor"] = { type: "board", source: "session", userId: "user-admin", companyIds: [companyId] };
    await client(admin).get(wakePath(companyId, dev.deviceId)).expect(200);
    await client(admin).put(wakePath(companyId, dev.deviceId))
      .send({ enabled: false, url: "https://hooks.example.com/wake" }).expect(200);
    const manual = await client(admin).post(wakeTriggerPath(companyId, dev.deviceId)).send({ force: true }).expect(200);
    expect(manual.body).toEqual({ triggered: false, reason: "disabled" });

    const noDbApp = express();
    noDbApp.use(express.json());
    noDbApp.use((req, _res, next) => { req.actor = board; next(); });
    noDbApp.use("/api", endpointBotRoutes());
    noDbApp.use(errorHandler);
    await request(noDbApp).get(`/api/companies/${companyId}/endpoints`).expect(200);
    await request(noDbApp).get(wakePath(companyId, dev.deviceId)).expect(404);
  });

  it("triggers best-effort wake on offline DB channel/task dispatch while keeping sync dispatch unchanged", async () => {
    const companyId = await seedCompany(), dev = await pair(companyId, "offbot");
    await client().put(wakePath(companyId, dev.deviceId)).send({
      enabled: true, url: "https://hooks.example.com/wake", cooldownSec: 60,
    }).expect(200);

    vi.spyOn(webPushCrypto, "assertSafeWebPushDispatchHost").mockResolvedValue({
      url: new URL("https://hooks.example.com/wake"), pinnedIp: "93.184.216.34",
      pinnedIps: ["93.184.216.34"], family: 4,
    });
    const postSpy = vi.spyOn(webPushCrypto, "postPinnedWebPush").mockResolvedValue({ status: 200 });

    const dbResult = await dispatchChannelMessageToEndpointDb(db, {
      companyId, messageText: "@offbot list /work", nowMs: Date.now() + 10 * 60_000,
    });
    expect(dbResult).toMatchObject({ matched: true, ok: false, reason: "endpoint_offline" });
    await vi.waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));

    resetWakeCooldownCacheForTests();
    await db.update(channelConfigs).set({
      configJson: {
        version: 1,
        devices: {
          [dev.deviceId]: {
            enabled: true, url: "https://hooks.example.com/wake", secretId: null,
            cooldownSec: 60, lastTriggeredAtMs: null, updatedAt: new Date().toISOString(),
          },
        },
      },
    }).where(and(eq(channelConfigs.companyId, companyId), eq(channelConfigs.kind, WAKE_WEBHOOK_CHANNEL_KIND)));
    await client().post(`/api/companies/${companyId}/endpoints/${dev.deviceId}/tasks`)
      .send({ kind: "list_dir", targetPath: "/work" }).expect(201);
    await vi.waitFor(() => expect(postSpy).toHaveBeenCalledTimes(2));

    const memory = createEndpointBotPairingService();
    const { code } = memory.issuePairingCode({ companyId, botName: "membot", requestedFolders: folders, nowMs: 1_000 });
    memory.completePairing({ code, ...pairBody, nowMs: 1_000 });
    const syncResult = dispatchChannelMessageToEndpoint({
      companyId, messageText: "@membot list /work", store: memory, nowMs: 600_000,
    });
    expect(syncResult).not.toBeInstanceOf(Promise);
    expect(syncResult).toMatchObject({ matched: true, ok: false, reason: "endpoint_offline" });
    expect(postSpy).toHaveBeenCalledTimes(2);
  });
});
