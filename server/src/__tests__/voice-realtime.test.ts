import { createHmac, randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, collabChannels, collabMessages, collabThreads, companies,
  companyMemberships, companySecrets, costEvents, createDb,
} from "@paperwork/db";
import { errorHandler } from "../middleware/error-handler.js";
import { botProactiveRoutes } from "../routes/bot-proactive.js";
import { VOICE_REALTIME_SECRET_NAMES, testVoiceRealtimeConfig } from "../services/voice-realtime-config.js";
import { serializeVoiceSessionMetadata } from "../services/voice-realtime-sessions.js";
import * as webPushCrypto from "../services/web-push-crypto.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const board: Request["actor"] = { type: "board", source: "local_implicit" };
const cfgPath = (c: string) => `/api/companies/${c}/voice-realtime/config`;
const testPath = (c: string) => `/api/companies/${c}/voice-realtime/config/test`;
const sessPath = (c: string) => `/api/companies/${c}/voice-realtime/sessions`;
const completePath = (c: string, s: string) => `/api/companies/${c}/voice-realtime/sessions/${s}/complete`;

const LIVEKIT_KEY = "API_lk_test_key_9a8b7c6d";
const LIVEKIT_SECRET = "lk_super_secret_never_leak_4e5f6a7b";
const OPENAI_KEY = "sk-proj-voice-realtime-secret-never-leak-1234567890";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let seq = 0;

beforeAll(async () => {
  vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "b".repeat(64));
  temp = await startEmbeddedPostgresTestDatabase("voice-realtime-s3b-");
  db = createDb(temp.connectionString);
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { vi.unstubAllEnvs(); await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

function client(actor: Request["actor"] = board) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", botProactiveRoutes(db));
  app.use(errorHandler);
  return request(app);
}

async function seedCompany(members: Array<[string, string]> = []) {
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: `Voice Co ${seq}`, issuePrefix: `VR${seq++}` });
  if (members.length) {
    await db.insert(companyMemberships).values(
      members.map(([principalId, membershipRole]) => ({
        companyId, principalType: "user", principalId, status: "active", membershipRole,
      })),
    );
  }
  return companyId;
}

async function seedThreadAndAgent(companyId: string) {
  const [ch] = await db.insert(collabChannels).values({ companyId, slug: `voice-${seq}`, name: "Voice Room" }).returning();
  const [th] = await db.insert(collabThreads).values({ companyId, channelId: ch.id, title: "Daily Call" }).returning();
  const [ag] = await db.insert(agents).values({ companyId, name: `VoiceAgent-${seq}`, role: "engineer", status: "idle" }).returning();
  return { channelId: ch.id, threadId: th.id, agentId: ag.id };
}

function verifyHs256Jwt(token: string, secret: string) {
  const parts = token.split(".");
  expect(parts).toHaveLength(3);
  const [h, p, sig] = parts;
  expect(sig).toBe(createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url"));
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>,
  };
}

describe("voice realtime config, HS256 JWT & session routes (BOT-3a S3B)", () => {
  it("enforces fail-closed 401/403 RBAC on config and session routes", async () => {
    const companyA = await seedCompany([["u-admin", "admin"], ["u-member", "member"], ["u-viewer", "viewer"]]);
    const companyB = await seedCompany([["u-other-admin", "admin"]]);
    for (const req of [
      client({ type: "none" }).get(cfgPath(companyA)),
      client({ type: "none" }).put(cfgPath(companyA)).send({ enabled: true }),
      client({ type: "none" }).delete(cfgPath(companyA)),
      client({ type: "none" }).post(testPath(companyA)),
      client({ type: "none" }).get(sessPath(companyA)),
      client({ type: "none" }).post(sessPath(companyA)).send({}),
    ]) {
      expect([401, 403]).toContain((await req).status);
    }
    for (const actor of [
      { type: "board", source: "session", userId: "u-member", companyIds: [companyA] } as Request["actor"],
      { type: "board", source: "session", userId: "u-viewer", companyIds: [companyA] } as Request["actor"],
      { type: "board", source: "session", userId: "u-other-admin", companyIds: [companyB] } as Request["actor"],
      { type: "agent", agentId: randomUUID(), companyId: companyA } as Request["actor"],
    ]) {
      expect((await client(actor).get(cfgPath(companyA))).status).toBe(403);
      expect((await client(actor).put(cfgPath(companyA)).send({ enabled: true })).status).toBe(403);
      expect((await client(actor).delete(cfgPath(companyA))).status).toBe(403);
      expect((await client(actor).post(testPath(companyA))).status).toBe(403);
    }
    const adminA: Request["actor"] = { type: "board", source: "session", userId: "u-admin", companyIds: [companyA] };
    expect((await client(adminA).get(cfgPath(companyA))).status).toBe(200);
    expect((await client(adminA).get(sessPath(companyB))).status).toBe(403);
  });

  it("encrypts secrets in company_secrets, redacts GET, preserves blank secrets, and blocks SSRF URLs", async () => {
    const companyId = await seedCompany();
    for (const badUrl of [
      "http://livekit.example.com", "ws://livekit.example.com", "wss://localhost",
      "wss://127.0.0.1", "wss://10.0.0.5", "wss://172.16.0.1", "wss://192.168.1.10",
      "wss://169.254.169.254/latest/meta-data", "wss://[::1]", "wss://[::ffff:127.0.0.1]",
    ]) {
      expect((await client().put(cfgPath(companyId)).send({ enabled: true, livekitUrl: badUrl })).status, badUrl).toBe(400);
    }
    const saved = await client().put(cfgPath(companyId)).send({
      enabled: true, livekitUrl: "wss://livekit.example.com", defaultModel: "gpt-realtime-mini",
      livekitApiKey: LIVEKIT_KEY, livekitApiSecret: LIVEKIT_SECRET, openaiApiKey: OPENAI_KEY,
    }).expect(200);
    expect(saved.body).toMatchObject({
      configured: true, enabled: true, livekitUrl: "wss://livekit.example.com", defaultModel: "gpt-realtime-mini",
      hasLivekitApiKey: true, hasLivekitApiSecret: true, hasOpenaiApiKey: true, readyForCalls: true,
    });
    for (const secret of [LIVEKIT_KEY, LIVEKIT_SECRET, OPENAI_KEY]) expect(JSON.stringify(saved.body)).not.toContain(secret);

    const storedSecrets = await db.select().from(companySecrets).where(eq(companySecrets.companyId, companyId));
    expect(storedSecrets.map((s) => s.name).sort()).toEqual(Object.values(VOICE_REALTIME_SECRET_NAMES).sort());

    const updated = await client().put(cfgPath(companyId)).send({
      livekitUrl: "https://voice.example.com", defaultModel: "gpt-realtime",
      livekitApiKey: "", livekitApiSecret: "   ",
    }).expect(200);
    expect(updated.body).toMatchObject({
      livekitUrl: "https://voice.example.com", defaultModel: "gpt-realtime",
      hasLivekitApiKey: true, hasLivekitApiSecret: true, hasOpenaiApiKey: true, readyForCalls: true,
    });

    const cleared = await client().put(cfgPath(companyId)).send({ clearOpenaiApiKey: true }).expect(200);
    expect(cleared.body).toMatchObject({ hasOpenaiApiKey: false, readyForCalls: false });

    const fetched = await client().get(cfgPath(companyId)).expect(200);
    for (const secret of [LIVEKIT_KEY, LIVEKIT_SECRET, OPENAI_KEY]) expect(JSON.stringify(fetched.body)).not.toContain(secret);
    expect((await client().delete(cfgPath(companyId)).expect(200)).body).toEqual({ deleted: true });
    expect((await client().get(cfgPath(companyId)).expect(200)).body).toMatchObject({ configured: false, readyForCalls: false });
  });

  it("verifies config/test HS256 minting and blocks DNS-rebinding private IPs without secret leakage", async () => {
    const companyId = await seedCompany();
    await client().put(cfgPath(companyId)).send({
      enabled: true, livekitUrl: "wss://livekit.example.com",
      livekitApiKey: LIVEKIT_KEY, livekitApiSecret: LIVEKIT_SECRET, openaiApiKey: OPENAI_KEY,
    }).expect(200);

    vi.spyOn(webPushCrypto, "assertSafeWebPushDispatchHost").mockResolvedValueOnce({
      url: new URL("https://livekit.example.com"), pinnedIp: "93.184.216.34", pinnedIps: ["93.184.216.34"], family: 4,
    });
    const okRes = await client().post(testPath(companyId)).expect(200);
    expect(okRes.body).toEqual({ ok: true, livekitUrlValid: true, hasAllCredentials: true, tokenMintOk: true });
    for (const secret of [LIVEKIT_KEY, LIVEKIT_SECRET, OPENAI_KEY]) expect(JSON.stringify(okRes.body)).not.toContain(secret);

    const ssrfRes = await testVoiceRealtimeConfig(db, companyId, { lookupFn: async () => [{ address: "10.0.0.42" }] });
    expect(ssrfRes).toMatchObject({ ok: false, livekitUrlValid: false, hasAllCredentials: true, tokenMintOk: true });
  });

  it("mints room-scoped HS256 JWT on session create and runs idempotent CAS complete with summary & billing", async () => {
    const companyA = await seedCompany([["member-a", "member"]]);
    const companyB = await seedCompany([["member-b", "member"]]);
    const { channelId, threadId, agentId } = await seedThreadAndAgent(companyA);
    const memberA: Request["actor"] = { type: "board", source: "session", userId: "member-a", companyIds: [companyA] };
    const memberB: Request["actor"] = { type: "board", source: "session", userId: "member-b", companyIds: [companyB] };

    await client(memberA).post(sessPath(companyA)).send({}).expect(400);
    await client().put(cfgPath(companyA)).send({
      enabled: true, livekitUrl: "wss://livekit.example.com", defaultModel: "gpt-realtime",
      livekitApiKey: LIVEKIT_KEY, livekitApiSecret: LIVEKIT_SECRET, openaiApiKey: OPENAI_KEY,
    }).expect(200);

    const created = await client(memberA).post(sessPath(companyA))
      .send({ channelId, threadId, agentId, participantName: "Alice" }).expect(201);
    const { session, roomUrl, participantToken } = created.body as {
      session: { id: string; roomName: string; status: string }; roomUrl: string; participantToken: string;
    };
    expect(roomUrl).toBe("wss://livekit.example.com");
    expect(session.status).toBe("active");
    expect(JSON.stringify(created.body)).not.toContain(LIVEKIT_SECRET);
    expect(JSON.stringify(created.body)).not.toContain(OPENAI_KEY);

    const { header, payload } = verifyHs256Jwt(participantToken, LIVEKIT_SECRET);
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    expect(payload.iss).toBe(LIVEKIT_KEY);
    expect(payload.sub).toBe("member-a");
    expect(Number(payload.exp) - Number(payload.iat)).toBe(900);
    expect(payload.video).toEqual({
      roomJoin: true, room: session.roomName, canPublish: true, canSubscribe: true,
      canPublishData: true, canUpdateOwnMetadata: false,
    });
    expect(typeof payload.metadata).toBe("string");
    expect(JSON.parse(payload.metadata as string)).toEqual({
      v: 1, companyId: companyA, sessionId: session.id, roomName: session.roomName,
      channelId, threadId, agentId, model: "gpt-realtime",
    });
    for (const secret of [LIVEKIT_SECRET, OPENAI_KEY]) expect(JSON.stringify(payload)).not.toContain(secret);
    expect(payload.metadata as string).not.toContain(LIVEKIT_KEY);

    const listed = await client(memberA).get(sessPath(companyA)).expect(200);
    expect(listed.body).toHaveLength(1);
    expect(listed.body[0].id).toBe(session.id);

    await client(memberB).post(completePath(companyB, session.id)).send({ durationSec: 10 }).expect(404);

    const completed1 = await client(memberA).post(completePath(companyA, session.id)).send({
      status: "completed", durationSec: 95, inputAudioTokens: 1200, outputAudioTokens: 800,
      inputTextTokens: 150, outputTextTokens: 100, costCents: 42,
      summaryMarkdown: `Call summary for user@example.com with leaked ${OPENAI_KEY}`,
    }).expect(200);
    expect(completed1.body).toMatchObject({ alreadyFinalized: false, session: { status: "completed" } });
    expect(completed1.body.summaryMessageId).toBeTruthy();
    expect(completed1.body.costEventId).toBeTruthy();

    const completed2 = await client(memberA).post(completePath(companyA, session.id)).send({
      status: "completed", durationSec: 999, costCents: 999, summaryMarkdown: "Duplicate summary",
    }).expect(200);
    expect(completed2.body.alreadyFinalized).toBe(true);
    expect(completed2.body.session.costCents).toBe(42);

    const msgs = await db.select().from(collabMessages)
      .where(and(eq(collabMessages.companyId, companyA), eq(collabMessages.threadId, threadId)));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ authorType: "system", actionKind: "channel_result" });
    expect(msgs[0].body).not.toContain(OPENAI_KEY);
    expect(msgs[0].body).not.toContain("user@example.com");

    const costs = await db.select().from(costEvents).where(eq(costEvents.companyId, companyA));
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({
      agentId, provider: "openai", billingType: "metered_api",
      inputTokens: 1350, outputTokens: 900, costCents: 42, automaticDedupeKey: `voice_session:${session.id}`,
    });

    const logs = await db.execute(sql`SELECT action, details FROM activity_log WHERE company_id = ${companyA}`);
    expect(JSON.stringify(logs)).not.toContain(LIVEKIT_SECRET);
    expect(JSON.stringify(logs)).not.toContain(OPENAI_KEY);
  });

  it("serializes canonical v:1 metadata fixture and enforces atomic CAS for cancelled and failed terminals", async () => {
    expect(serializeVoiceSessionMetadata({
      companyId: "11111111-1111-4111-8111-111111111111", sessionId: "22222222-2222-4222-8222-222222222222",
      roomName: "pw-voice-11111111-abcdef123456", channelId: "33333333-3333-4333-8333-333333333333",
      threadId: "44444444-4444-4444-8444-444444444444", agentId: "55555555-5555-4555-8555-555555555555",
      model: "gpt-realtime",
    })).toBe(
      "{\"v\":1,\"companyId\":\"11111111-1111-4111-8111-111111111111\",\"sessionId\":\"22222222-2222-4222-8222-222222222222\",\"roomName\":\"pw-voice-11111111-abcdef123456\",\"channelId\":\"33333333-3333-4333-8333-333333333333\",\"threadId\":\"44444444-4444-4444-8444-444444444444\",\"agentId\":\"55555555-5555-4555-8555-555555555555\",\"model\":\"gpt-realtime\"}",
    );

    const companyId = await seedCompany([["member-cas", "member"]]);
    const member: Request["actor"] = { type: "board", source: "session", userId: "member-cas", companyIds: [companyId] };
    await client().put(cfgPath(companyId)).send({
      enabled: true, livekitUrl: "wss://livekit.example.com", defaultModel: "gpt-realtime",
      livekitApiKey: LIVEKIT_KEY, livekitApiSecret: LIVEKIT_SECRET, openaiApiKey: OPENAI_KEY,
    }).expect(200);

    for (const terminal of ["cancelled", "failed"] as const) {
      const created = await client(member).post(sessPath(companyId)).send({}).expect(201);
      const sessionId = (created.body as { session: { id: string } }).session.id;
      const first = await client(member).post(completePath(companyId, sessionId))
        .send({ status: terminal, durationSec: 12 }).expect(200);
      expect(first.body).toMatchObject({ alreadyFinalized: false, session: { status: terminal, durationSec: 12 } });
      const second = await client(member).post(completePath(companyId, sessionId))
        .send({ status: "completed", durationSec: 99 }).expect(200);
      expect(second.body).toMatchObject({ alreadyFinalized: true, session: { status: terminal, durationSec: 12 } });
    }
  });
});
