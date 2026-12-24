import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, instanceSettings,
  issueComments, issues, missions, workflowDefinitions, workflowRuns, type Db,
} from "@paperwork/db";
import type { AdapterExecutionContext } from "../adapters/types.js";
import { heartbeatService } from "../services/heartbeat.js";
import { reconcileProvider403LadderWakeups } from "../services/heartbeat-provider403-ladder.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// S1-11 real-path regression: a mission closeout run whose primary adapter fails must have its
// adapter_fallback successor queued by the real enqueue (wake workflow_run_id NULL) and claimed,
// and closeout runs (plus their process_lost_retry children) must settle at cleanup.
const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
  runningProcesses: new Map(),
}));

const completed = {
  exitCode: 0, signal: null, timedOut: false, usage: null,
  provider: "test", model: "test", resultJson: null, runtimeServices: [],
};

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let root: string;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("closeout-fallback-");
  db = createDb(temp.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "closeout-fallback-"));
  vi.stubEnv("PAPERCLIP_HOME", root);
  vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
  vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(root, "storage"));
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "11".repeat(32));
  await db.insert(instanceSettings).values({ singletonKey: "default" });
  await db.update(instanceSettings).set({ experimental: { enableHeartbeatFinalizationV1: true } });
}, 60_000);

beforeEach(() => { adapter.mockReset().mockResolvedValue(completed); });

afterAll(async () => {
  await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
  await db?.$client.end();
  await temp?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
}, 60_000);

function invocationRunIds() {
  return adapter.mock.calls.map(([ctx]) => (ctx as AdapterExecutionContext).runId);
}

async function seedWorld() {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const workflowRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "S1-11 closeout fallback", issuePrefix: randomUUID(), status: "active" });
  await db.insert(agents).values({
    id: agentId, companyId, name: "S1-11 closeout owner", status: "idle", adapterType: "codex_local",
    adapterConfig: { cwd: root, promptTemplate: "S1-11 closeout fallback", fallback: { order: [{ command: "/bin/echo" }] } },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 5, sessionCompaction: { maxRawInputTokens: 0 } } },
    permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "S1-11 mission", status: "active" });
  const workflowDefinitionId = randomUUID();
  await db.insert(workflowDefinitions).values({ id: workflowDefinitionId, companyId, name: "S1-11 workflow", status: "active", stepsJson: [] });
  await db.insert(workflowRuns).values({
    id: workflowRunId, workflowId: workflowDefinitionId, companyId, missionId,
    status: "failed", triggeredBy: "test", startedAt: new Date(Date.now() - 7_300_000), completedAt: new Date(Date.now() - 6_900_000),
  });
  const [issue] = await db.insert(issues).values({
    companyId, missionId, title: "closeout oversight", status: "in_progress", assigneeAgentId: agentId,
    originKind: "mission_main_executor_oversight",
  }).returning();
  return { companyId, agentId, missionId, workflowRunId, issueId: issue!.id };
}

/** Real mission-supervision closeout wake + run, exactly as app.ts requests it. */
async function startCloseoutRun(world: Awaited<ReturnType<typeof seedWorld>>) {
  const closeoutRun = await heartbeatService(db).wakeup(world.agentId, {
    source: "assignment",
    triggerDetail: "system",
    reason: "mission_terminal_run_closeout",
    payload: {
      issueId: world.issueId,
      missionId: world.missionId,
      mutation: "mission_terminal_run_closeout",
      workflowRunId: world.workflowRunId,
      runStatus: "failed",
      planUnitKey: "unit-1",
    },
    requestedByActorType: "system",
    requestedByActorId: "mission-owner-supervision-monitor",
    contextSnapshot: {
      missionId: world.missionId,
      source: "mission_supervision_closeout",
      workflowRunId: world.workflowRunId,
      runStatus: "failed",
      planUnitKey: "unit-1",
    },
  });
  if (!closeoutRun?.id || !closeoutRun.wakeupRequestId) throw new Error("closeout wake did not bind a durable run");
  return closeoutRun;
}

async function runRow(id: string) {
  return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0] ?? null;
}

// S1-11 rework 1: the verifier's P1 scenario. While the closeout-family run's adapter executes,
// another running run takes the issue (both owner columns). The settling run's cleanup must
// leave the issue, its owner fields, its comments and its waiting wakes exactly as they were.
async function insertCompetingOwnerRun(world: Awaited<ReturnType<typeof seedWorld>>): Promise<string> {
  const competingRunId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: competingRunId, companyId: world.companyId, agentId: world.agentId, issueId: world.issueId,
    invocationSource: "automation", triggerDetail: "system", status: "running",
    contextSnapshot: { issueId: world.issueId, source: "test_competing_owner" },
  });
  await db.update(issues)
    .set({ executionRunId: competingRunId, checkoutRunId: competingRunId })
    .where(eq(issues.id, world.issueId));
  return competingRunId;
}

async function issueOwnershipSnapshot(issueId: string) {
  const [row] = await db.select({
    status: issues.status,
    executionRunId: issues.executionRunId,
    checkoutRunId: issues.checkoutRunId,
  }).from(issues).where(eq(issues.id, issueId));
  if (!row) throw new Error("issue row disappeared");
  return row;
}

async function issueCommentsFor(issueId: string) {
  return db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, issueId));
}

async function fallbackDescendants(parentRunId: string) {
  return db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, (await runRow(parentRunId))!.companyId),
    eq(heartbeatRuns.retryOfRunId, parentRunId),
  ));
}

it("claims an adapter_fallback run queued by the real enqueue after a closeout adapter failure", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);
  // The live defect shape: the primary adapter rejects (devin weekly quota), so the failure
  // path queues the adapter_fallback successor through the real enqueue function.
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    if (ctx.runId === closeoutRun.id) throw new Error("primary adapter exited unexpectedly");
    return completed;
  });

  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const fallbacks = await fallbackDescendants(closeoutRun.id);
  if (fallbacks.length !== 1) throw new Error(`expected exactly one fallback successor, found ${fallbacks.length}`);
  const fallback = fallbacks[0]!;
  const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, fallback.wakeupRequestId!));
  expect(wake).toMatchObject({ reason: "adapter_fallback", requestKind: "adapter_fallback", workflowRunId: null });

  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === fallback.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const settledFallback = await runRow(fallback.id);
  expect(settledFallback?.status).toBe("succeeded");
  expect(settledFallback?.startedAt).not.toBeNull();
}, 30_000);

it("keeps another run's issue ownership when a succeeded closeout run settles", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);
  let competingRunId: string | null = null;
  let beforeCleanup: Awaited<ReturnType<typeof issueOwnershipSnapshot>> | null = null;
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    if (ctx.runId === closeoutRun.id) {
      competingRunId = await insertCompetingOwnerRun(world);
      beforeCleanup = await issueOwnershipSnapshot(world.issueId);
    }
    return completed;
  });

  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  const settled = await runRow(closeoutRun.id);
  expect(settled?.status).toBe("succeeded");
  expect(settled?.settledAt).not.toBeNull();
  expect(await issueOwnershipSnapshot(world.issueId)).toEqual(beforeCleanup);
  expect(beforeCleanup).toMatchObject({
    status: "in_progress", executionRunId: competingRunId, checkoutRunId: competingRunId,
  });
  expect(await issueCommentsFor(world.issueId)).toHaveLength(0);
}, 30_000);

it("keeps another run's issue ownership when an adapter_fallback closeout run settles", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);
  let competingRunId: string | null = null;
  let beforeCleanup: Awaited<ReturnType<typeof issueOwnershipSnapshot>> | null = null;
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    if (ctx.runId === closeoutRun.id) throw new Error("primary adapter exited unexpectedly");
    // The only other invocation in this world is the adapter_fallback successor.
    competingRunId = await insertCompetingOwnerRun(world);
    beforeCleanup = await issueOwnershipSnapshot(world.issueId);
    return completed;
  });

  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const fallbacks = await fallbackDescendants(closeoutRun.id);
  if (fallbacks.length !== 1) throw new Error(`expected exactly one fallback successor, found ${fallbacks.length}`);
  const fallback = fallbacks[0]!;

  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === fallback.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  const settled = await runRow(fallback.id);
  expect(settled?.status).toBe("succeeded");
  expect(settled?.settledAt).not.toBeNull();
  expect(await issueOwnershipSnapshot(world.issueId)).toEqual(beforeCleanup);
  expect(beforeCleanup).toMatchObject({
    status: "in_progress", executionRunId: competingRunId, checkoutRunId: competingRunId,
  });
}, 30_000);

it("keeps another run's issue ownership when a process_lost_retry closeout run settles", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  const wakeId = randomUUID();
  const retryRunId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: wakeId, companyId: world.companyId, agentId: world.agentId, source: "automation", triggerDetail: "system",
    reason: "process_lost_retry", payload: { issueId: world.issueId, retryOfRunId: closeoutRun.id },
    status: "queued", runId: retryRunId, requestKind: "process_lost_retry",
    issueId: world.issueId, missionId: world.missionId, workflowRunId: world.workflowRunId,
    requestedByActorType: "system",
  });
  await db.insert(heartbeatRuns).values({
    id: retryRunId, companyId: world.companyId, agentId: world.agentId, issueId: world.issueId,
    invocationSource: "automation", triggerDetail: "system", status: "queued", wakeupRequestId: wakeId,
    retryOfRunId: closeoutRun.id, processLossRetryCount: 1,
    contextSnapshot: {
      issueId: world.issueId, missionId: world.missionId, retryOfRunId: closeoutRun.id,
      workflowRunId: world.workflowRunId, wakeReason: "process_lost_retry",
      wakeSource: "assignment", wakeTriggerDetail: "system", source: "mission_supervision_closeout",
      dispatchGeneration: 10,
    },
  });
  let competingRunId: string | null = null;
  let beforeCleanup: Awaited<ReturnType<typeof issueOwnershipSnapshot>> | null = null;
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    if (ctx.runId === retryRunId) {
      competingRunId = await insertCompetingOwnerRun(world);
      beforeCleanup = await issueOwnershipSnapshot(world.issueId);
    }
    return completed;
  });

  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === retryRunId)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  const settled = await runRow(retryRunId);
  expect(settled?.status).toBe("succeeded");
  expect(settled?.settledAt).not.toBeNull();
  expect(await issueOwnershipSnapshot(world.issueId)).toEqual(beforeCleanup);
  expect(beforeCleanup).toMatchObject({
    executionRunId: competingRunId, checkoutRunId: competingRunId,
  });
}, 30_000);

it("releases the issue to todo and settles when a succeeded closeout run owns it", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    if (ctx.runId === closeoutRun.id) {
      await db.update(issues)
        .set({ executionRunId: closeoutRun.id, checkoutRunId: closeoutRun.id })
        .where(eq(issues.id, world.issueId));
    }
    return completed;
  });

  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  const settled = await runRow(closeoutRun.id);
  expect(settled?.status).toBe("succeeded");
  expect(settled?.settledAt).not.toBeNull();
  expect(await issueOwnershipSnapshot(world.issueId)).toMatchObject({
    status: "todo", executionRunId: null, checkoutRunId: null,
  });
}, 30_000);

it("leaves the other owner's waiting wake untouched when a succeeded closeout run settles", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);
  const waitingWakeId = randomUUID();
  let competingRunId: string | null = null;
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    if (ctx.runId === closeoutRun.id) {
      competingRunId = await insertCompetingOwnerRun(world);
      await db.insert(agentWakeupRequests).values({
        id: waitingWakeId, companyId: world.companyId, agentId: world.agentId,
        source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: world.issueId }, status: "deferred_issue_execution",
        requestKind: "issue_assigned", issueId: world.issueId, missionId: world.missionId,
        requestedByActorType: "system", requestedByActorId: "board",
      });
    }
    return completed;
  });

  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  const settled = await runRow(closeoutRun.id);
  expect(settled?.status).toBe("succeeded");
  expect(settled?.settledAt).not.toBeNull();
  expect(await issueOwnershipSnapshot(world.issueId)).toMatchObject({
    status: "in_progress", executionRunId: competingRunId, checkoutRunId: competingRunId,
  });
  const [waitingWake] = await db.select().from(agentWakeupRequests)
    .where(eq(agentWakeupRequests.id, waitingWakeId));
  expect(waitingWake).toMatchObject({
    status: "deferred_issue_execution", runId: null, error: null, finishedAt: null,
  });
}, 30_000);

it("claims and settles closeout retries after a real provider 403 ladder hop", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);
  const provider403Error = "provider request failed: HTTP 403 Forbidden from upstream provider";
  // The closeout run and its fallback both exhaust with the provider 403 so the automatic
  // restart chain ends terminal and the real ladder can schedule its rung for the closeout
  // anchor. The ladder run itself fails once more (generic adapter failure) so the real
  // enqueue queues its adapter_fallback — the successor whose claim walks through the hop.
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    const context = ctx.context as Record<string, unknown>;
    if (context.wakeReason === "mission_terminal_run_closeout") throw new Error(provider403Error);
    if (context.wakeReason === "adapter_fallback" && context.fallbackOfRunId === closeoutRun.id) {
      throw new Error(provider403Error);
    }
    if (context.wakeReason === "provider_403_retry") throw new Error("primary adapter exited unexpectedly");
    return completed;
  });

  // Phase 1: the closeout run fails with the provider 403 and the real enqueue queues its fallback.
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const closeoutFallbacks = await fallbackDescendants(closeoutRun.id);
  if (closeoutFallbacks.length !== 1) throw new Error(`expected one fallback successor, found ${closeoutFallbacks.length}`);

  // Phase 2: that fallback also exhausts with the 403 (fallback attempt cap reached → terminal).
  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutFallbacks[0]!.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  // Phase 3: the real ladder schedules the rung anchored on the closeout run.
  const ladder = await reconcileProvider403LadderWakeups(db, { now: new Date(Date.now() + 6 * 60_000) });
  expect(ladder.scheduled).toBe(1);
  const [rung] = await db.select().from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.companyId, world.companyId), eq(agentWakeupRequests.reason, "provider_403_retry")));
  expect(rung).toMatchObject({
    status: "queued", runId: null, requestKind: "provider_403_retry",
    issueId: world.issueId, missionId: world.missionId, workflowRunId: world.workflowRunId,
  });
  expect(rung?.payload).toMatchObject({ anchorRunId: closeoutRun.id, attempt: 1 });

  // Phase 4: the real promotion turns the rung into a run whose retry_of_run_id column is empty
  // (the anchor lives only in the context) — the real provider 403 hop shape.
  await heartbeatService(db).resumeQueuedRuns();
  const [promotedRung] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, rung!.id));
  const hopRunId = promotedRung?.runId;
  if (!hopRunId) throw new Error("provider 403 ladder rung was not promoted into a run");
  const hopRun = await runRow(hopRunId);
  expect(hopRun?.retryOfRunId).toBeNull();
  expect(hopRun?.contextSnapshot).toMatchObject({
    source: "mission_supervision_closeout",
    wakeReason: "provider_403_retry",
    workflowRunId: world.workflowRunId,
    retryOfRunId: closeoutRun.id,
  });
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === hopRunId)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  // Phase 5: the hop run's adapter_fallback successor (real enqueue) is claimed through the
  // context anchor and settles.
  const hopFallbacks = await fallbackDescendants(hopRunId);
  if (hopFallbacks.length !== 1) throw new Error(`expected one fallback after the 403 hop, found ${hopFallbacks.length}`);
  const hopFallback = hopFallbacks[0]!;
  const [hopFallbackWake] = await db.select().from(agentWakeupRequests)
    .where(eq(agentWakeupRequests.id, hopFallback.wakeupRequestId!));
  expect(hopFallbackWake).toMatchObject({ reason: "adapter_fallback", requestKind: "adapter_fallback", workflowRunId: null });
  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === hopFallback.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const settledFallback = await runRow(hopFallback.id);
  expect(settledFallback?.status).toBe("succeeded");
  expect(settledFallback?.settledAt).not.toBeNull();

  // Phase 6: a process_lost_retry after the 403 hop (real enqueue shape: the wake carries the
  // workflow run id, the column points at the hop run) is claimed and settles at cleanup.
  const wakeId = randomUUID();
  const retryRunId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: wakeId, companyId: world.companyId, agentId: world.agentId, source: "automation", triggerDetail: "system",
    reason: "process_lost_retry", payload: { issueId: world.issueId, retryOfRunId: hopRunId },
    status: "queued", runId: retryRunId, requestKind: "process_lost_retry",
    issueId: world.issueId, missionId: world.missionId, workflowRunId: world.workflowRunId,
    requestedByActorType: "system",
  });
  await db.insert(heartbeatRuns).values({
    id: retryRunId, companyId: world.companyId, agentId: world.agentId, issueId: world.issueId,
    invocationSource: "automation", triggerDetail: "system", status: "queued", wakeupRequestId: wakeId,
    retryOfRunId: hopRunId, processLossRetryCount: 1,
    contextSnapshot: {
      issueId: world.issueId, missionId: world.missionId, retryOfRunId: hopRunId,
      workflowRunId: world.workflowRunId, wakeReason: "process_lost_retry",
      wakeSource: "assignment", wakeTriggerDetail: "system", source: "mission_supervision_closeout",
      dispatchGeneration: 10,
    },
  });
  await db.update(issues).set({ executionRunId: retryRunId, checkoutRunId: retryRunId })
    .where(eq(issues.id, world.issueId));

  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === retryRunId)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const settledRetry = await runRow(retryRunId);
  expect(settledRetry?.status).toBe("succeeded");
  expect(settledRetry?.settledAt).not.toBeNull();
}, 60_000);

it("settles a successful closeout run at cleanup instead of the recovery lane", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);

  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const settled = await runRow(closeoutRun.id);
  expect(settled?.status).toBe("succeeded");
  expect(settled?.settledAt).not.toBeNull();
}, 30_000);

it("settles a process_lost_retry closeout child at cleanup", async () => {
  const world = await seedWorld();
  const closeoutRun = await startCloseoutRun(world);
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === closeoutRun.id)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  const wakeId = randomUUID();
  const retryRunId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: wakeId, companyId: world.companyId, agentId: world.agentId, source: "automation", triggerDetail: "system",
    reason: "process_lost_retry", payload: { issueId: world.issueId, retryOfRunId: closeoutRun.id },
    status: "queued", runId: retryRunId, requestKind: "process_lost_retry",
    issueId: world.issueId, missionId: world.missionId, workflowRunId: world.workflowRunId,
    requestedByActorType: "system",
  });
  await db.insert(heartbeatRuns).values({
    id: retryRunId, companyId: world.companyId, agentId: world.agentId, issueId: world.issueId,
    invocationSource: "automation", triggerDetail: "system", status: "queued", wakeupRequestId: wakeId,
    retryOfRunId: closeoutRun.id, processLossRetryCount: 1,
    contextSnapshot: {
      issueId: world.issueId, missionId: world.missionId, retryOfRunId: closeoutRun.id,
      workflowRunId: world.workflowRunId, wakeReason: "process_lost_retry",
      wakeSource: "assignment", wakeTriggerDetail: "system", source: "mission_supervision_closeout",
      dispatchGeneration: 10,
    },
  });
  await db.update(issues).set({ executionRunId: retryRunId, checkoutRunId: closeoutRun.id })
    .where(eq(issues.id, world.issueId));

  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter(id => id === retryRunId)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const settled = await runRow(retryRunId);
  expect(settled?.status).toBe("succeeded");
  expect(settled?.settledAt).not.toBeNull();
}, 30_000);
