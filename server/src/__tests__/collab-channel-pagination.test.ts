// Real embedded PostgreSQL tests for BOT-MEM-1A2 server-side SQL pagination on collab channels.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, collabChannels, collabMessages, collabThreads, companies, createDb, type Db } from "@paperwork/db";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/index.js";
import { collabChannelsRoutes } from "../routes/collab-channels.js";
import { collabChannelsService } from "../services/collab-channels.js";
import {
  buildListMessagesQuery, buildListThreadsQuery, MAX_COLLAB_LIST_LIMIT,
  normalizeServiceLimit, parseCollabListLimitQuery,
} from "../services/collab-channel-queries.js";
import { executeMcpCollabTool, type McpCollabActorContext } from "../services/mcp-collab-tools.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

type TestActor = { type: "board" | "agent" | "none"; userId?: string; agentId?: string; companyId?: string; companyIds?: string[]; source?: string };

function createApp(db: Db, actor: TestActor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as { actor?: unknown }).actor = { source: "session", ...actor }; next(); });
  app.use("/api", collabChannelsRoutes(db));
  app.use(errorHandler);
  return app;
}

function expectBadRequest(fn: () => unknown) {
  try {
    fn();
    expect.unreachable("expected 400 HttpError");
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
    expect((err as HttpError).message).toBe("Invalid limit");
  }
}

describe("collab channel SQL pagination", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let coA: string, coB: string, chA: string, chB: string, thA: string, thB: string, agentA: string;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("collab-channel-pagination-");
    db = createDb(temp.connectionString);
    const [companyA] = await db.insert(companies).values({ name: `CoA-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
    const [companyB] = await db.insert(companies).values({ name: `CoB-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
    coA = companyA.id; coB = companyB.id;
    const [agA] = await db.insert(agents).values({ companyId: coA, name: "alpha", status: "running" }).returning();
    const [agB] = await db.insert(agents).values({ companyId: coB, name: "beta", status: "running" }).returning();
    agentA = agA.id;
    const [chanA] = await db.insert(collabChannels).values({
      companyId: coA, slug: `ch-a-${randomUUID()}`, name: "Chan A", memberAgentIds: [agA.id], leadAgentId: agA.id,
    }).returning();
    const [chanB] = await db.insert(collabChannels).values({
      companyId: coB, slug: `ch-b-${randomUUID()}`, name: "Chan B", memberAgentIds: [agB.id], leadAgentId: agB.id,
    }).returning();
    chA = chanA.id; chB = chanB.id;

    const seededThreads = [];
    for (let i = 1; i <= 4; i += 1) {
      const ts = new Date(`2026-01-01T01:00:0${i}.000Z`);
      const [row] = await db.insert(collabThreads).values({
        companyId: coA, channelId: chA, title: `t${i}`, status: "open", createdAt: ts, updatedAt: ts,
      }).returning();
      seededThreads.push(row);
    }
    thA = seededThreads[0].id;
    const [otherThread] = await db.insert(collabThreads).values({
      companyId: coB, channelId: chB, title: "tb1", status: "open",
      createdAt: new Date("2026-01-01T02:00:00.000Z"), updatedAt: new Date("2026-01-01T02:00:00.000Z"),
    }).returning();
    thB = otherThread.id;

    for (let i = 1; i <= 5; i += 1) {
      await db.insert(collabMessages).values({
        companyId: coA, channelId: chA, threadId: thA, authorType: "user",
        actionKind: "message", body: `m${i}`, createdAt: new Date(`2026-01-01T00:00:0${i}.000Z`),
      });
    }
    await db.insert(collabMessages).values({
      companyId: coB, channelId: chB, threadId: thB, authorType: "user",
      actionKind: "message", body: "b1", createdAt: new Date("2026-01-01T00:00:09.000Z"),
    });
  }, 60_000);

  afterAll(async () => {
    try { await db?.$client.end({ timeout: 5 }); } finally { await temp?.cleanup(); }
  });

  it("validates parseCollabListLimitQuery and normalizeServiceLimit matrices", () => {
    expect(parseCollabListLimitQuery(undefined)).toBeUndefined();
    expect(parseCollabListLimitQuery("1")).toBe(1);
    expect(parseCollabListLimitQuery(String(MAX_COLLAB_LIST_LIMIT))).toBe(200);
    for (const bad of ["", "0", "201", "-1", "1.5", " 5", "1e1", "abc", ["5", "10"], 5, null]) {
      expectBadRequest(() => parseCollabListLimitQuery(bad));
    }
    expect(normalizeServiceLimit(undefined)).toBeUndefined();
    expect(normalizeServiceLimit(0)).toBe(1);
    expect(normalizeServiceLimit(-4)).toBe(1);
    expect(normalizeServiceLimit(3.9)).toBe(3);
    expect(normalizeServiceLimit(999)).toBe(MAX_COLLAB_LIST_LIMIT);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "5" as unknown as number]) {
      expectBadRequest(() => normalizeServiceLimit(bad));
    }
  });

  it("returns latest N messages in ASC chronological order and enforces 2-company isolation", async () => {
    const svc = collabChannelsService(db);
    expect((await svc.listMessages(coA, chA, thA, { limit: 2 })).map((m) => m.body)).toEqual(["m4", "m5"]);
    expect((await svc.listMessages(coA, chA, thA)).map((m) => m.body)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    await expect(svc.listMessages(coA, chA, thA, { limit: Number.NaN })).rejects.toMatchObject({ status: 400, message: "Invalid limit" });
    expect(await svc.listMessages(coA, chB, thB, { limit: 10 })).toEqual([]);
    expect(await svc.listMessages(coB, chA, thA, { limit: 10 })).toEqual([]);
    expect(await svc.listThreads(coA, chB, { limit: 10 })).toEqual([]);
    expect(await svc.listThreads(coB, chA, { limit: 10 })).toEqual([]);
    expect((await svc.listThreads(coA, chA, { limit: 10 })).map((t) => t.title)).not.toContain("tb1");
    expect((await svc.listMessages(coA, chA, thA, { limit: 10 })).map((m) => m.body)).not.toContain("b1");
  });

  it("returns newest N threads ordered by updatedAt DESC", async () => {
    const svc = collabChannelsService(db);
    expect((await svc.listThreads(coA, chA, { limit: 2 })).map((t) => t.title)).toEqual(["t4", "t3"]);
    expect((await svc.listThreads(coA, chA)).map((t) => t.title)).toEqual(["t4", "t3", "t2", "t1"]);
  });

  it("preserves MCP check_inbox parity for bounded messages and threads", async () => {
    const actor: McpCollabActorContext = { companyId: coA, actorType: "agent", actorId: agentA, agentId: agentA };
    const msgRes = await executeMcpCollabTool(db, actor, "check_inbox", { channelId: chA, threadId: thA, limit: 2 }) as { messages: Array<{ body: string }> };
    expect(msgRes.messages.map((m) => m.body)).toEqual(["m4", "m5"]);
    const thRes = await executeMcpCollabTool(db, actor, "check_inbox", { channelId: chA, limit: 2 }) as { threads: Array<{ title: string }> };
    expect(thRes.threads.map((t) => t.title)).toEqual(["t4", "t3"]);
  });

  it("enforces REST ?limit= pagination, 400 validation, 401 unauth, and 403-before-400 ordering", async () => {
    const boardA = createApp(db, { type: "board", userId: "u-a", companyIds: [coA] });
    const threadsPath = `/api/companies/${coA}/collab-channels/${chA}/threads`;
    const messagesPath = `${threadsPath}/${thA}/messages`;

    const tBounded = await request(boardA).get(`${threadsPath}?limit=2`);
    expect(tBounded.status).toBe(200);
    expect(tBounded.body.map((t: { title: string }) => t.title)).toEqual(["t4", "t3"]);
    const tAll = await request(boardA).get(threadsPath);
    expect(tAll.status).toBe(200);
    expect(tAll.body.map((t: { title: string }) => t.title)).toEqual(["t4", "t3", "t2", "t1"]);

    const mBounded = await request(boardA).get(`${messagesPath}?limit=2`);
    expect(mBounded.status).toBe(200);
    expect(mBounded.body.map((m: { body: string }) => m.body)).toEqual(["m4", "m5"]);
    const mAll = await request(boardA).get(messagesPath);
    expect(mAll.status).toBe(200);
    expect(mAll.body.map((m: { body: string }) => m.body)).toEqual(["m1", "m2", "m3", "m4", "m5"]);

    for (const qs of ["limit=0", "limit=201", "limit=abc", "limit=2&limit=3"]) {
      expect((await request(boardA).get(`${threadsPath}?${qs}`)).status).toBe(400);
      expect((await request(boardA).get(`${messagesPath}?${qs}`)).status).toBe(400);
    }
    const unauth = createApp(db, { type: "none", source: "none" });
    expect((await request(unauth).get(`${threadsPath}?limit=2`)).status).toBe(401);
    expect((await request(unauth).get(`${messagesPath}?limit=2`)).status).toBe(401);

    const wrongCompany = createApp(db, { type: "board", userId: "u-b", companyIds: [coB] });
    expect((await request(wrongCompany).get(`${threadsPath}?limit=abc`)).status).toBe(403);
    expect((await request(wrongCompany).get(`${messagesPath}?limit=abc`)).status).toBe(403);
  });

  it("compiles and plans SQL LIMIT on bounded queries (non-vacuity)", async () => {
    const tBound = buildListThreadsQuery(db, coA, chA, 2).toSQL();
    const tUnbound = buildListThreadsQuery(db, coA, chA, undefined).toSQL();
    expect(tBound.sql).toMatch(/\blimit\s+\$\d+/i);
    expect(tBound.params).toContain(2);
    expect(tUnbound.sql).not.toMatch(/\blimit\b/i);

    const mBound = buildListMessagesQuery(db, coA, chA, thA, 2).toSQL();
    const mUnbound = buildListMessagesQuery(db, coA, chA, thA, undefined).toSQL();
    expect(mBound.sql).toMatch(/order by.+desc.+\blimit\s+\$\d+/i);
    expect(mBound.params).toContain(2);
    expect(mUnbound.sql).not.toMatch(/\blimit\b/i);

    const tPlan = await db.$client.unsafe(`EXPLAIN (FORMAT JSON) ${tBound.sql}`, tBound.params as (string | number)[]);
    const mPlan = await db.$client.unsafe(`EXPLAIN (FORMAT JSON) ${mBound.sql}`, mBound.params as (string | number)[]);
    expect(JSON.stringify(tPlan)).toContain('"Node Type":"Limit"');
    expect(JSON.stringify(mPlan)).toContain('"Node Type":"Limit"');
  });
});
