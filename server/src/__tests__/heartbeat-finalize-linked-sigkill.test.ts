import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createDb, agents, agentWakeupRequests, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { runningProcesses } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

if (!embeddedPostgresSupport.supported)
  console.warn(
    `Skipping heartbeat linked-run SIGKILL escalation test: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );

type Db = ReturnType<typeof createDb>;
type FakeChild = ChildProcess & {
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

function fakeChild() {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    pid: 98765,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  }) as unknown as FakeChild;
  const kill = vi.fn((_signal?: NodeJS.Signals) => {
    child.killed = true;
    return true;
  });
  child.kill = kill as FakeChild["kill"];
  const close = (code = 0) => {
    child.exitCode = code;
    child.emit("close", code, null);
  };
  return { child, kill, close };
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(await condition()).toBe(true);
}

async function seedRunningLinkedRun(db: Db) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const runId = randomUUID();
  const wakeupRequestId = randomUUID();
  const issuePrefix = `SK${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  const now = new Date();

  await db.insert(companies).values({
    id: companyId,
    name: "Linked run SIGKILL escalation",
    issuePrefix,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Runner",
    role: "engineer",
    status: "running",
    adapterType: "process",
    adapterConfig: { command: "/bin/true" },
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    identifier: `${issuePrefix}-1`,
    title: "Issue completed while child remains alive",
    status: "in_progress",
    priority: "medium",
    assigneeAgentId: agentId,
    issueNumber: 1,
  });
  await db.insert(agentWakeupRequests).values({
    id: wakeupRequestId,
    companyId,
    agentId,
    source: "assignment",
    triggerDetail: "system",
    reason: "issue_assigned",
    payload: { issueId },
    status: "claimed",
    runId,
    claimedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId,
    agentId,
    issueId,
    invocationSource: "assignment",
    triggerDetail: "system",
    status: "running",
    wakeupRequestId,
    contextSnapshot: { issueId },
    startedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  await db.update(issues).set({
    checkoutRunId: runId,
    executionRunId: runId,
    executionLockedAt: now,
  }).where(eq(issues.id, issueId));

  return { companyId, agentId, issueId, runId, wakeupRequestId };
}

async function getRun(db: Db, runId: string) {
  return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0] ?? null);
}

describeEmbeddedPostgres("heartbeat linked-run SIGKILL escalation", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-linked-sigkill-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(() => {
    runningProcesses.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    runningProcesses.clear();
    if (db) {
      await waitForHeartbeatExecutionsToDrain(db).catch(() => {});
      await db.$client.end({ timeout: 5 }).catch(() => {});
    }
    await tempDb?.cleanup();
  });

  it("terminalizes promptly but defers child termination through the post-close grace window", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_TERMINAL_CHILD_GRACE_MS", "30");
    const fixture = await seedRunningLinkedRun(db);
    const { child, kill } = fakeChild();
    runningProcesses.set(fixture.runId, { child, graceSec: 1 });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.finalizeLinkedRunsForIssueStatus({
      issueId: fixture.issueId,
      companyId: fixture.companyId,
      status: "done",
      linkedRunIds: [fixture.runId],
    });

    expect(result).toEqual({ finalized: 1, runIds: [fixture.runId] });
    expect(kill).not.toHaveBeenCalled();
    expect(runningProcesses.has(fixture.runId)).toBe(true);
    expect((await getRun(db, fixture.runId))).toMatchObject({ status: "succeeded", errorCode: null });

    await waitFor(() => kill.mock.calls.length >= 1);
    expect(kill.mock.calls[0]).toEqual(["SIGTERM"]);
    await waitFor(() => kill.mock.calls.length >= 2);
    expect(kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  }, 5_000);

  it("cancels the post-close termination when the child exits cleanly during grace", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_TERMINAL_CHILD_GRACE_MS", "35");
    const fixture = await seedRunningLinkedRun(db);
    const { child, kill, close } = fakeChild();
    runningProcesses.set(fixture.runId, { child, graceSec: 1 });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.finalizeLinkedRunsForIssueStatus({
      issueId: fixture.issueId,
      companyId: fixture.companyId,
      status: "done",
      linkedRunIds: [fixture.runId],
    });

    expect(result.finalized).toBe(1);
    close(0);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(kill).not.toHaveBeenCalled();
  });

  it("runs the same terminal finalizer when issueService commits done without a route hook", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_TERMINAL_CHILD_GRACE_MS", "35");
    const fixture = await seedRunningLinkedRun(db);
    const { child, kill } = fakeChild();
    runningProcesses.set(fixture.runId, { child, graceSec: 1 });
    heartbeatService(db);

    const updated = await issueService(db).update(fixture.issueId, { status: "done" });

    expect(updated?.status).toBe("done");
    expect((await getRun(db, fixture.runId))).toMatchObject({ status: "succeeded", errorCode: null });
    expect(kill).not.toHaveBeenCalled();
    await waitFor(() => kill.mock.calls.length >= 1);
    expect(kill.mock.calls[0]).toEqual(["SIGTERM"]);
  });

  it("releases the issue lock and drains a queued run in the orphan-reaper backstop", async () => {
    const fixture = await seedRunningLinkedRun(db);
    const queuedRunId = randomUUID();
    const now = new Date();
    await db.update(issues).set({ status: "done", completedAt: now }).where(eq(issues.id, fixture.issueId));
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      contextSnapshot: {},
      createdAt: new Date(now.getTime() + 1),
      updatedAt: now,
    });
    const { child, kill } = fakeChild();
    runningProcesses.set(fixture.runId, { child, graceSec: 1 });

    const heartbeat = heartbeatService(db);
    await heartbeat.reapOrphanedRuns({ staleThresholdMs: 0, activeExecutionTimeoutMs: 0, queuedStaleThresholdMs: 0 });

    expect(kill.mock.calls[0]).toEqual(["SIGTERM"]);
    expect((await getRun(db, fixture.runId))).toMatchObject({
      status: "succeeded",
      errorCode: "issue_done_child_not_exited",
    });
    const issue = await db.select().from(issues).where(eq(issues.id, fixture.issueId)).then((rows) => rows[0] ?? null);
    expect(issue).toMatchObject({ checkoutRunId: null, executionRunId: null });
    await waitFor(async () => (await getRun(db, queuedRunId))?.status !== "queued");
    expect((await getRun(db, queuedRunId))?.status).not.toBe("queued");
  }, 10_000);
});
