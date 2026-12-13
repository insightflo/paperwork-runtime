import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, collabChannels, collabMessages, collabThreads, companies, companyMemberships, createDb, type Db,
} from "@paperwork/db";
import { collabChannelsRoutes } from "../routes/collab-channels.js";
import { mcpCollabRoutes } from "../routes/mcp-collab.js";
import { errorHandler } from "../middleware/index.js";
import { MAX_SNIPPET_CHARS } from "../services/collab-message-search.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

type Actor = Request["actor"];
let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const [coA, coB, chA1, chA2, chArch, chB1, thA1, thA1b, thA2, thArch, thB1, agentA, agentB] =
  Array.from({ length: 13 }, () => randomUUID());
let msgFtsId = "";
let msgOtherThId = "";
let msgChA2Id = "";
let msgOldId = "";
let msgKoId = "";

function makeApp(actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", collabChannelsRoutes(db));
  app.use("/api", mcpCollabRoutes(db));
  app.use(errorHandler);
  return app;
}

const boardA: Actor = { type: "board", userId: "board-a", companyIds: [coA], source: "session" };
const boardB: Actor = { type: "board", userId: "board-b", companyIds: [coB], source: "session" };
const viewerA: Actor = { type: "board", userId: "viewer-a", companyIds: [coA], source: "session" };
const actorAgentA: Actor = { type: "agent", agentId: agentA, companyId: coA, source: "agent_key" };
const actorAgentB: Actor = { type: "agent", agentId: agentB, companyId: coB, source: "agent_key" };
const unauth: Actor = { type: "none", source: "none" };
const searchUrl = (companyId: string) => `/api/companies/${companyId}/collab-channels/search`;
const mcpUrl = (companyId: string) => `/api/companies/${companyId}/mcp/collab`;

function mcpRpc(actor: Actor, companyId: string, method: string, params?: unknown) {
  return request(makeApp(actor)).post(mcpUrl(companyId)).send({ jsonrpc: "2.0", id: 1, method, params });
}
function mcpCall(actor: Actor, companyId: string, name: string, args: unknown) {
  return mcpRpc(actor, companyId, "tools/call", { name, arguments: args });
}

async function seedMsg(opts: { companyId: string; channelId: string; threadId: string; body: string; ageHours?: number }) {
  const id = randomUUID();
  await db.insert(collabMessages).values({
    id, companyId: opts.companyId, channelId: opts.channelId, threadId: opts.threadId,
    authorType: "agent", authorId: agentA, actionKind: "message", body: opts.body,
    createdAt: opts.ageHours ? sql`now() - make_interval(hours => ${opts.ageHours})` : undefined,
  });
  return id;
}

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("cms-api-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: coA, name: "Search API Co A", issuePrefix: "SAPA" },
    { id: coB, name: "Search API Co B", issuePrefix: "SAPB" },
  ]);
  await db.insert(agents).values([
    { id: agentA, companyId: coA, name: "searcher-a", status: "running" },
    { id: agentB, companyId: coB, name: "searcher-b", status: "running" },
  ]);
  await db.insert(companyMemberships).values({
    companyId: coA, principalType: "user", principalId: "viewer-a", status: "active", membershipRole: "viewer",
  });
  await db.insert(collabChannels).values([
    { id: chA1, companyId: coA, slug: "ops-a1", name: "Ops A1" },
    { id: chA2, companyId: coA, slug: "ops-a2", name: "Ops A2" },
    { id: chArch, companyId: coA, slug: "ops-arch", name: "Ops Archived", archivedAt: new Date("2026-01-01T00:00:00Z") },
    { id: chB1, companyId: coB, slug: "ops-b1", name: "Ops B1" },
  ]);
  await db.insert(collabThreads).values([
    { id: thA1, companyId: coA, channelId: chA1, title: "Thread A1" },
    { id: thA1b, companyId: coA, channelId: chA1, title: "Thread A1b" },
    { id: thA2, companyId: coA, channelId: chA2, title: "Thread A2" },
    { id: thArch, companyId: coA, channelId: chArch, title: "Thread Archived" },
    { id: thB1, companyId: coB, channelId: chB1, title: "Thread B1" },
  ]);

  const paddedBody = `${"prefix ".repeat(45)}nebuladeploy rollout verified ${"suffix ".repeat(45)}`;
  msgFtsId = await seedMsg({ companyId: coA, channelId: chA1, threadId: thA1, body: paddedBody });
  msgOtherThId = await seedMsg({ companyId: coA, channelId: chA1, threadId: thA1b, body: "nebuladeploy secondary thread note" });
  msgChA2Id = await seedMsg({ companyId: coA, channelId: chA2, threadId: thA2, body: "nebuladeploy channel two note" });
  msgOldId = await seedMsg({ companyId: coA, channelId: chA1, threadId: thA1, body: "nebuladeploy stale note", ageHours: 48 });
  msgKoId = await seedMsg({ companyId: coA, channelId: chA1, threadId: thA1, body: "실시간 초미세먼지경보 대응 매뉴얼" });
  await seedMsg({ companyId: coA, channelId: chArch, threadId: thArch, body: "nebuladeploy 초미세먼지경보 archived hidden" });
  await seedMsg({ companyId: coB, channelId: chB1, threadId: thB1, body: "nebuladeploy 초미세먼지경보 companyB secret" });
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

describe("REST GET /companies/:companyId/collab-channels/search", () => {
  it("enforces 401/403 before 400 validation, validates params, and returns 404 for unknown/archived/other-company channelId", async () => {
    expect((await request(makeApp(unauth)).get(`${searchUrl(coA)}?q=`)).status).toBe(401);
    expect((await request(makeApp(boardB)).get(`${searchUrl(coA)}?q=`)).status).toBe(403);
    expect((await request(makeApp(actorAgentB)).get(`${searchUrl(coA)}?q=`)).status).toBe(403);

    for (const qs of ["q=a", "q=valid&limit=0", "q=valid&limit=101", "q=valid&limit=2&limit=3", "q=valid&sinceHours=0", "q=valid&channelId=bad", "q=valid&threadId=bad"]) {
      expect((await request(makeApp(boardA)).get(`${searchUrl(coA)}?${qs}`)).status).toBe(400);
    }

    for (const cid of [randomUUID(), chArch, chB1]) {
      const res = await request(makeApp(boardA)).get(`${searchUrl(coA)}?q=nebuladeploy&channelId=${cid}`);
      expect(res.status).toBe(404);
    }
  });

  it("returns FTS and Korean ILIKE hits with filters, bounded snippets, ISO dates, and archived/tenant isolation", async () => {
    const ftsRes = await request(makeApp(boardA)).get(`${searchUrl(coA)}?q=nebuladeploy`);
    expect(ftsRes.status).toBe(200);
    const hits = ftsRes.body.messages as Array<{ id: string; snippet: string; createdAt: string; matchSource: string }>;
    expect(new Set(hits.map((h) => h.id))).toEqual(new Set([msgFtsId, msgOtherThId, msgChA2Id, msgOldId]));
    const padded = hits.find((h) => h.id === msgFtsId);
    expect(padded?.matchSource).toBe("fts");
    expect(padded?.snippet.length ?? 999).toBeLessThanOrEqual(MAX_SNIPPET_CHARS);
    expect(padded?.snippet).toContain("nebuladeploy");
    expect(typeof padded?.createdAt).toBe("string");
    expect(Number.isNaN(Date.parse(padded?.createdAt ?? ""))).toBe(false);

    const koRes = await request(makeApp(boardA)).get(`${searchUrl(coA)}?q=${encodeURIComponent("미세먼지")}`);
    expect(koRes.status).toBe(200);
    expect(koRes.body.messages).toHaveLength(1);
    expect(koRes.body.messages[0]).toMatchObject({ id: msgKoId, matchSource: "ilike" });

    const scoped = await request(makeApp(boardA))
      .get(`${searchUrl(coA)}?q=nebuladeploy&channelId=${chA1}&threadId=${thA1}&sinceHours=24`);
    expect(scoped.status).toBe(200);
    expect(scoped.body.messages.map((m: { id: string }) => m.id)).toEqual([msgFtsId]);
  });
});

describe("MCP read-only tool search_channel_messages", () => {
  it("lists 9 tools including search_channel_messages and permits read-only viewer and agent calls", async () => {
    const listRes = await mcpRpc(boardA, coA, "tools/list");
    expect(listRes.status).toBe(200);
    const tools = listRes.body.result.tools as Array<{ name: string; inputSchema: { additionalProperties?: boolean } }>;
    expect(tools).toHaveLength(9);
    const searchTool = tools.find((t) => t.name === "search_channel_messages");
    expect(searchTool?.inputSchema.additionalProperties).toBe(false);

    const viewerRes = await mcpCall(viewerA, coA, "search_channel_messages", { q: "nebuladeploy", sinceHours: 24, channelId: chA1, threadId: thA1 });
    expect(viewerRes.status).toBe(200);
    expect(viewerRes.body.error).toBeUndefined();
    const viewerPayload = JSON.parse(viewerRes.body.result.content[0].text) as { messages: Array<{ id: string; snippet: string; createdAt: string }> };
    expect(viewerPayload.messages.map((m) => m.id)).toEqual([msgFtsId]);
    expect(viewerPayload.messages[0].snippet.length).toBeLessThanOrEqual(MAX_SNIPPET_CHARS);
    expect(Number.isNaN(Date.parse(viewerPayload.messages[0].createdAt))).toBe(false);

    const agentRes = await mcpCall(actorAgentA, coA, "search_channel_messages", { q: "미세먼지", limit: 10 });
    expect(agentRes.status).toBe(200);
    expect(agentRes.body.error).toBeUndefined();
    const agentPayload = JSON.parse(agentRes.body.result.content[0].text) as { messages: Array<{ id: string; matchSource: string }> };
    expect(agentPayload.messages).toHaveLength(1);
    expect(agentPayload.messages[0]).toMatchObject({ id: msgKoId, matchSource: "ilike" });
  });

  it("enforces -32004 on missing/archived/foreign channelId, -32602 on extra properties, and -32003 on MCP policy deny", async () => {
    for (const cid of [randomUUID(), chArch, chB1]) {
      const res = await mcpCall(actorAgentA, coA, "search_channel_messages", { q: "nebuladeploy", channelId: cid });
      expect(res.status).toBe(200);
      expect(res.body.error.code).toBe(-32004);
    }

    const strictRes = await mcpCall(boardA, coA, "search_channel_messages", { q: "nebuladeploy", foo: 1 });
    expect(strictRes.status).toBe(200);
    expect(strictRes.body.error.code).toBe(-32602);

    await db.update(agents)
      .set({ adapterConfig: { mcpAccessPolicy: { mode: "denylist", servers: ["paperwork-collab"] } } })
      .where(eq(agents.id, agentA));
    try {
      const denied = await mcpCall(actorAgentA, coA, "search_channel_messages", { q: "nebuladeploy" });
      expect(denied.status).toBe(200);
      expect(denied.body.error.code).toBe(-32003);
    } finally {
      await db.update(agents).set({ adapterConfig: {} }).where(eq(agents.id, agentA));
    }
  });
});
