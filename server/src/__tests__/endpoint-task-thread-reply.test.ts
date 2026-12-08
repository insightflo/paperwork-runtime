import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, collabChannels, collabMessages, collabThreads, companies, createDb } from "@paperwork/db";
import { personalEndpointTasks } from "@paperwork/db/schema/personal_endpoint_bots";
import { collabChannelsService } from "../services/collab-channels.js";
import {
  ackTaskResultDb, completePairingDb, enqueueLocalTaskDb, issuePairingCodeDb,
} from "../services/endpoint-bot-db-store.js";
import { postEndpointTaskThreadReply } from "../services/endpoint-task-thread-reply.js";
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
});
