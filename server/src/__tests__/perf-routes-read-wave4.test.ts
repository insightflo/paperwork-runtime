import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { collabMessages, collabThreads, type Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { collabChannelsRoutes } from "../routes/collab-channels.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const CHANNEL_ID = "33333333-3333-4333-8333-333333333333";
const THREAD_ID = "44444444-4444-4444-8444-444444444444";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

function createDeferredQuery() {
  let resolvePromise!: (rows: unknown[]) => void;
  const promise = new Promise<unknown[]>((resolve) => {
    resolvePromise = resolve;
  });
  const chain: Record<string, unknown> = {
    from: vi.fn((table: unknown) => {
      chain.table = table;
      return chain;
    }),
    where: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
  };
  return { chain, resolve: resolvePromise };
}

function createFakeDb() {
  const queries: ReturnType<typeof createDeferredQuery>[] = [];
  const select = vi.fn(() => {
    const query = createDeferredQuery();
    queries.push(query);
    return query.chain;
  });
  return { db: { select } as unknown as Db, queries, select };
}

async function flushAsync(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function createApp(db: Db, actor: Record<string, unknown> = {
  type: "board",
  userId: "board-user-1",
  source: "local_implicit",
}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { actor?: unknown }).actor = actor;
    next();
  });
  app.use("/api", collabChannelsRoutes(db));
  app.use(errorHandler);
  return app;
}

function huddleMetadata(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "workflow.exception-huddle.v1",
    missionId: "mission-1",
    workflowRunId: "run-1",
    sourceStepId: "qa-step",
    sourceIssueId: null,
    workProductLinks: [],
    participants: { ownerAgentId: "owner-1", producerAgentId: "producer-1", validatorAgentId: "validator-1" },
    maxRounds: 2,
    currentRound: 1,
    timeoutAt: "2026-11-30T00:10:00.000Z",
    status: "open",
    decision: null,
    decidedByAgentId: null,
    decidedAt: null,
    roundTurns: { "1": [], "2": [] },
    failureSummary: "QA rejected the draft",
    ...overrides,
  };
}

function threadRow() {
  return {
    id: THREAD_ID,
    companyId: COMPANY_ID,
    channelId: CHANNEL_ID,
    title: "[Huddle] qa-step: QA rejected the draft",
    status: "open",
    ownerAgentId: "owner-1",
    assignmentCount: 0,
    replyCount: 0,
    createdByActorType: "agent",
    createdAt: new Date("2026-11-30T00:00:00.000Z"),
    updatedAt: new Date("2026-11-30T00:01:00.000Z"),
  };
}

function messageRow(id: string, createdAt: string, metadata: Record<string, unknown> | null) {
  return {
    id,
    companyId: COMPANY_ID,
    channelId: CHANNEL_ID,
    threadId: THREAD_ID,
    authorType: "system",
    authorId: null,
    actionKind: "message",
    targetAgentId: null,
    body: "huddle state",
    expectsReply: true,
    createdAt: new Date(createdAt),
    metadata,
  };
}

describe("read hot routes wave 4 query concurrency", () => {
  it("starts huddle thread and message reads together on the detail GET", async () => {
    const { db, queries, select } = createFakeDb();
    const olderMessage = messageRow("message-older", "2026-11-30T00:01:00.000Z", huddleMetadata());
    const newerMessage = messageRow("message-newer", "2026-11-30T00:02:00.000Z", huddleMetadata({ currentRound: 2 }));

    const pending = request(createApp(db)).get(`/api/companies/${COMPANY_ID}/collab-channels/huddles/${THREAD_ID}`).then((res) => res);
    await flushAsync();

    expect(select).toHaveBeenCalledTimes(2);
    expect(queries[0]?.chain.table).toBe(collabThreads);
    expect(queries[1]?.chain.table).toBe(collabMessages);

    queries[0]?.resolve([threadRow()]);
    queries[1]?.resolve([olderMessage, newerMessage]);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(select).toHaveBeenCalledTimes(2);
    expect(res.body.thread).toMatchObject({ id: THREAD_ID, companyId: COMPANY_ID, channelId: CHANNEL_ID });
    expect(res.body.huddle).toMatchObject({ currentRound: 2, failureSummary: "QA rejected the draft" });
    expect(res.body.messages.map((message: { id: string }) => message.id)).toEqual(["message-older", "message-newer"]);
    expect(res.body.messages[0]).toMatchObject({ metadata: expect.objectContaining({ currentRound: 1 }) });
  });

  it("returns 404 when the huddle thread is absent after the overlapped reads", async () => {
    const { db, queries } = createFakeDb();
    const pending = request(createApp(db)).get(`/api/companies/${COMPANY_ID}/collab-channels/huddles/${THREAD_ID}`).then((res) => res);
    await flushAsync();

    queries[0]?.resolve([]);
    queries[1]?.resolve([]);
    const res = await pending;

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Huddle not found" });
  });

  it("keeps company authorization ahead of both huddle detail reads", async () => {
    const { db, select } = createFakeDb();
    const res = await request(createApp(db, { type: "agent", companyId: OTHER_COMPANY_ID }))
      .get(`/api/companies/${COMPANY_ID}/collab-channels/huddles/${THREAD_ID}`);

    expect(res.status).toBe(403);
    expect(select).not.toHaveBeenCalled();
  });
});
