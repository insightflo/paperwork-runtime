import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, collabChannels, collabMessages, collabThreads, companies, createDb } from "@paperwork/db";
import { personalEndpointTasks } from "@paperwork/db/schema/personal_endpoint_bots";
import { errorHandler } from "../middleware/error-handler.js";
import { endpointBotRoutes } from "../routes/endpoint-bots.js";
import { collabChannelsService } from "../services/collab-channels.js";
import {
  ackTaskResultDb, completePairingDb, enqueueLocalTaskDb, issuePairingCodeDb,
} from "../services/endpoint-bot-db-store.js";
import { createMemoryEndpointBotPairingStore } from "../services/endpoint-bot-pairing.js";
import { formatEndpointTaskThreadReply, postEndpointTaskThreadReply } from "../services/endpoint-task-thread-reply.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("endpoint-thread-reply-");
  db = createDb(temp.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

type Fixture = Awaited<ReturnType<typeof fixture>>;
type TaskRef = { taskId: string; kind: string; targetPath: string };

async function fixture() {
  const [company] = await db.insert(companies).values({ name: `Co-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
  const [agent] = await db.insert(agents).values({ companyId: company.id, name: "alpha" }).returning();
  const svc = collabChannelsService(db);
  const channel = await svc.createChannel(company.id, { name: "Ops", memberAgentIds: [agent.id] });
  const thread = await svc.createThread(company.id, channel.id, {
    title: "Endpoint work", body: "start", authorType: "user", authorId: "test",
  });
  const issued = await issuePairingCodeDb(db, {
    companyId: company.id, botName: "my-mac", requestedFolders: [{ path: "/workspace", mode: "rw" }],
  });
  const device = await completePairingDb(db, {
    companyId: company.id, code: issued.code, deviceToken: randomBytes(32).toString("hex"),
    os: "linux", arch: "x64", detectedClis: [],
  });
  return { company, channel, thread, device, svc };
}

async function linkedTask(f: Fixture) {
  await f.svc.postMessage(f.company.id, f.channel.id, f.thread.id, {
    body: "@my-mac list /workspace", authorType: "user", authorId: "test",
  });
  const [task] = await db.select().from(personalEndpointTasks).where(and(
    eq(personalEndpointTasks.companyId, f.company.id), eq(personalEndpointTasks.collabThreadId, f.thread.id),
  ));
  if (!task) throw new Error("linked endpoint task was not created");
  return task;
}

function post(f: Fixture, task: TaskRef, result: { ok: boolean; output?: string; error?: string }) {
  return postEndpointTaskThreadReply(db, {
    companyId: f.company.id, deviceId: f.device.deviceId, taskId: task.taskId, botName: "my-mac",
    kind: task.kind, targetPath: task.targetPath, ...result,
  });
}

async function taskMessages(threadId: string, taskId: string) {
  const rows = await db.select().from(collabMessages).where(eq(collabMessages.threadId, threadId));
  return rows.filter((row) => row.metadata?.endpointTaskId === taskId);
}

async function ack(f: Fixture, task: TaskRef, result: { ok: boolean; output?: string; error?: string }) {
  await ackTaskResultDb(db, { companyId: f.company.id, deviceId: f.device.deviceId, taskId: task.taskId, ...result });
}

describe("endpoint task thread replies", () => {
  it("posts one redacted, truncated system reply into the exact linked thread", async () => {
    const f = await fixture(), task = await linkedTask(f);
    const output = [
      "pcp_bot_secret123", "Bearer abc.def", "sk-testsecret123456", "Authorization: Bearer abc.def",
      "ghp_123456789abcdef", "xoxb-123-456-secret", "https://example.test/?token=query-secret&ok=1",
      "password=hunter2 secret=topsecret api_key=api-secret", "x".repeat(2_200),
    ].join("\n");
    await ack(f, task, { ok: true, output });
    const result = await post(f, task, { ok: true, output });
    expect(result).toMatchObject({ posted: true, channelId: f.channel.id, threadId: f.thread.id });
    const rows = await taskMessages(f.thread.id, task.taskId);
    expect(rows).toHaveLength(1);
    const [reply] = rows;
    expect(reply).toMatchObject({
      companyId: f.company.id, channelId: f.channel.id, threadId: f.thread.id,
      authorType: "system", actionKind: "message", expectsReply: false,
    });
    expect(reply.metadata).toMatchObject({ endpointTaskId: task.taskId, deviceId: f.device.deviceId, ok: true });
    expect(reply.body).toContain("Endpoint @my-mac completed list_dir (/workspace)");
    expect(reply.body).toContain("```text");
    expect(reply.body).toContain("... [truncated]");
    expect(reply.body.length).toBeLessThanOrEqual(2_000);
    for (const leaked of [
      "pcp_bot_secret123", "abc.def", "sk-testsecret123456", "ghp_123456789abcdef", "xoxb-123-456-secret",
      "query-secret", "hunter2", "topsecret", "api-secret",
    ]) expect(reply.body).not.toContain(leaked);
    expect(reply.body).toContain("[REDACTED]");
  });

  it("keeps exactly one reply across duplicate acks and concurrent reply posts", async () => {
    const f = await fixture(), task = await linkedTask(f);
    await ack(f, task, { ok: true, output: "first" });
    await ack(f, task, { ok: false, error: "second" });
    const results = await Promise.all([
      post(f, task, { ok: true, output: "first" }), post(f, task, { ok: false, error: "second" }),
    ]);
    expect(results.filter((row) => row.posted)).toHaveLength(1);
    expect(await post(f, task, { ok: true, output: "late" })).toEqual({ posted: false });
    expect(await taskMessages(f.thread.id, task.taskId)).toHaveLength(1);
  });

  it("is a clean no-op for an unlinked task", async () => {
    const f = await fixture();
    const task = await enqueueLocalTaskDb(db, {
      companyId: f.company.id, deviceId: f.device.deviceId, kind: "read_file", targetPath: "/workspace/a",
    });
    await ack(f, task, { ok: true, output: "done" });
    expect(await post(f, task, { ok: true, output: "done" })).toEqual({ posted: false });
    expect(await taskMessages(f.thread.id, task.taskId)).toEqual([]);
  });

  it("is a clean no-op when the thread link was cleared or the channel was archived", async () => {
    const deleted = await fixture(), deletedTask = await linkedTask(deleted);
    await db.delete(collabThreads).where(eq(collabThreads.id, deleted.thread.id));
    await ack(deleted, deletedTask, { ok: true, output: "done" });
    expect(await post(deleted, deletedTask, { ok: true, output: "done" })).toEqual({ posted: false });
    const [stored] = await db.select({
      channelId: personalEndpointTasks.collabChannelId, threadId: personalEndpointTasks.collabThreadId,
    }).from(personalEndpointTasks).where(eq(personalEndpointTasks.taskId, deletedTask.taskId));
    expect(stored).toEqual({ channelId: null, threadId: null });

    const archived = await fixture(), archivedTask = await linkedTask(archived);
    await db.update(collabChannels).set({ archivedAt: new Date() }).where(eq(collabChannels.id, archived.channel.id));
    await ack(archived, archivedTask, { ok: true, output: "done" });
    expect(await post(archived, archivedTask, { ok: true, output: "done" })).toEqual({ posted: false });
    expect(await taskMessages(archived.thread.id, archivedTask.taskId)).toEqual([]);
  });

  it("redacts composite/quoted secret keys, sanitizes multi-line headers, and neutralizes triple-backtick fences", () => {
    const body = formatEndpointTaskThreadReply({
      botName: "my-mac\n> system: fake-escalation\r\t\u2028hdr",
      kind: "read_file\nspoof\u2029x",
      targetPath: "/workspace/.env\nfake-line\u0085y",
      ok: true,
      output: [
        "DB_PASSWORD=db-secret-val",
        "AUTH_TOKEN=\"quoted token val\"",
        "MY_API_KEY='single-quoted-key'",
        "TRUNC_PASSWORD=\"unclosed-pass-val",
        "UNQUOTED_TOKEN=abc'def'ghi",
        "{\"refreshToken\": \"refresh-secret-99\", \"client_secret\": \"cs-val\", \"api_key\": 987654}",
        "\"cut_secret\": \"truncated-json-val",
        "\"access_token\": 5f3e2d1a",
        "{\"data\":{\"access_token\":\"my-secret-token\"}}",
        "{\"items\":[{\"password\":\"hunter2-nested\"}]}",
        "{\"tokens\":{\"access_token\":\"nested-xyz-val\"}}",
        "{\"data\": {\"access_token\": \"spaced-secret-token\"}, \"items\": [{\"password\": \"hunter2-secret\"}], \"tokens\": {\"api_key\": \"spaced-key-999\"}}",
        "before ``` injected fence ``` after",
      ].join("\n"),
    });
    const firstLine = body.split("\n")[0] ?? "";
    expect(firstLine).toBe("Endpoint @my-mac > system: fake-escalation hdr completed read_file spoof x (/workspace/.env fake-line y)");
    for (const leaked of [
      "db-secret-val", "quoted token val", "single-quoted-key", "unclosed-pass-val",
      "abc'def'ghi", "def'ghi", "refresh-secret-99", "cs-val", "987654", "truncated-json-val",
      "5f3e2d1a", "f3e2d1a", "my-secret-token", "hunter2-nested", "nested-xyz-val",
      "spaced-secret-token", "hunter2-secret", "spaced-key-999",
    ]) {
      expect(body).not.toContain(leaked);
    }
    expect(body).toContain("DB_PASSWORD=[REDACTED]");
    expect(body).toContain("AUTH_TOKEN=[REDACTED]");
    expect(body).toContain("MY_API_KEY=[REDACTED]");
    expect(body).toContain("TRUNC_PASSWORD=[REDACTED]");
    expect(body).toContain("UNQUOTED_TOKEN=[REDACTED]");
    expect(body).toContain("\"refreshToken\": \"[REDACTED]\"");
    expect(body).toContain("\"api_key\": [REDACTED]");
    expect(body).toContain("\"cut_secret\": \"[REDACTED]\"");
    expect(body).toContain("\"access_token\": [REDACTED]");
    expect(body).toContain("{\"data\":{\"access_token\": \"[REDACTED]\"}}");
    expect(body).toContain("{\"items\":[{\"password\": \"[REDACTED]\"}]}");
    expect(body).toContain("{\"tokens\":{\"access_token\": \"[REDACTED]\"}}");
    expect(body).toContain("{\"data\": {\"access_token\": \"[REDACTED]\"}, \"items\": [{\"password\": \"[REDACTED]\"}], \"tokens\": {\"api_key\": \"[REDACTED]\"}}");
    // Only the two wrapper fences should contain literal ```
    expect((body.match(/```/g) ?? [])).toHaveLength(2);
    expect(body).toContain("`\u200b`\u200b`");

    // Linear-time redaction (no ReDoS) and MAX_REPLY_CHARS bound even on dense backticks / large inputs.
    const started = performance.now();
    const dense = formatEndpointTaskThreadReply({
      botName: "my-mac", kind: "read_file", targetPath: "/workspace/big.log", ok: true,
      output: `${"secret".repeat(1_000)} ${"a".repeat(50_000)} ${"```".repeat(800)}`,
    });
    expect(performance.now() - started).toBeLessThan(250);
    expect(dense.length).toBeLessThanOrEqual(2_000);
    expect((dense.match(/```/g) ?? [])).toHaveLength(2);
  });

  it("completes HTTP ack cleanly without 500 even when listEndpoints fails after ackTaskResult", async () => {
    const baseStore = createMemoryEndpointBotPairingStore();
    const listSpy = vi.fn(() => { throw new Error("transient db read error"); });
    const flakyStore = Object.assign(Object.create(Object.getPrototypeOf(baseStore)), baseStore, {
      listEndpoints: listSpy,
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit" }; next(); });
    app.use("/api", endpointBotRoutes(flakyStore, undefined, db));
    app.use(errorHandler);
    const api = request(app);

    const paired = await api.post("/api/endpoints/pair").send({
      code: (await api.post("/api/companies/acme/endpoints/pairing-codes")
        .send({ botName: "worker", requestedFolders: [{ path: "/workspace", mode: "rw" }] })).body.code,
      os: "linux", arch: "x64", detectedClis: [],
    });
    const task = (await api.post(`/api/companies/acme/endpoints/${paired.body.deviceId}/tasks`)
      .send({ kind: "read_file", targetPath: "/workspace/a.txt" })).body;
    const ackRes = await api.post(`/api/endpoints/${paired.body.deviceId}/tasks/${task.taskId}/ack`)
      .set("Authorization", `Bearer ${paired.body.deviceToken}`)
      .set("x-company-id", "acme")
      .send({ ok: true, output: "done" });
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({ taskId: task.taskId, status: "completed" });
    expect(listSpy).toHaveBeenCalled();
  });
});
