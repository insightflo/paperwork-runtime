// S1-18: a retry that started at once must be able to use the artifact tools.
// Real dispatch: reconcileDueWorkflowStepRetries creates the run for a free agent while the
// step stays pending with retry state `dispatching`; the first artifact tool call binds it.
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, heartbeatRuns, issues, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import { agentArtifactFixture } from "./helpers/agent-artifact-tool-fixture.js";
import { executeCoreWorkflowTool } from "../services/workflow/core-tool-executor.js";
import { executeAgentArtifactTool } from "../services/workflow/agent-artifact-tool.js";
import { reconcileDueWorkflowStepRetries } from "../services/workflow/retry-reconciler.js";
import { reconcileWorkflow } from "../services/workflow/reconciler.js";
import { readWorkflowRetryMetadata } from "../services/workflow/retry-policy.js";
import { sweepOrphanedLocks } from "../services/heartbeat-orphan-lock-sweeper.js";
import { claimHeartbeatWithRecoveryGuard } from "../services/heartbeat-recovery-guard.js";
import { issueService } from "../services/issues.js";

// Keep the auto-started heartbeat alive: the test drives the tool call while the run is running.
const { executeSpy } = vi.hoisted(() => ({ executeSpy: vi.fn() }));
vi.mock("../adapters/index.js", async (original) => {
  const actual = await original<typeof import("../adapters/index.js")>();
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      type: "process",
      supportsLocalAgentJwt: false,
      sessionCodec: { deserialize: () => null, serialize: () => null, getDisplayId: () => null },
      execute: executeSpy,
      testEnvironment: async () => ({ status: "pass", checks: [] }),
    })),
    runningProcesses: new Map(),
  };
});

// The fake adapter never settles: the run stays running while the test drives the tool.
executeSpy.mockImplementation(() => new Promise(() => {}));

// Settlement-sync probe: records every syncWorkflowRunState call and can be armed to fail
// the first settlement sync of one run. Used by the lost-run tests to prove (I) a throwing
// settlement sync is reported as a failed pass and (J) a live execution signal means no
// sync at all. Product code is never changed for the injection.
const { syncStateProbe } = vi.hoisted(() => ({
  syncStateProbe: { failOnceForRunId: null as string | null, calls: [] as string[] },
}));
vi.mock("../services/workflow/dag-engine.js", async (original) => {
  const actual = await original<typeof import("../services/workflow/dag-engine.js")>();
  const actualSyncWorkflowRunState = actual.syncWorkflowRunState;
  return {
    ...actual,
    syncWorkflowRunState: (
      db: Parameters<typeof actualSyncWorkflowRunState>[0],
      runId: Parameters<typeof actualSyncWorkflowRunState>[1],
      source?: Parameters<typeof actualSyncWorkflowRunState>[2],
      options?: Parameters<typeof actualSyncWorkflowRunState>[3],
    ) => {
      syncStateProbe.calls.push(runId);
      if (syncStateProbe.failOnceForRunId === runId) {
        syncStateProbe.failOnceForRunId = null;
        return Promise.reject(new Error("injected settlement sync failure"));
      }
      return actualSyncWorkflowRunState(db, runId, source, options);
    },
  };
});

vi.setConfig({ testTimeout: 60_000 });

type Fixture = Awaited<ReturnType<typeof agentArtifactFixture>>;
type World = Awaited<ReturnType<typeof seedImmediateRetry>>;

async function readStep(db: Fixture["db"], id: string) {
  return (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, id)))[0]!;
}
async function readIssue(db: Fixture["db"], id: string) {
  return (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
}
const retryOf = (step: { metadata: unknown }) =>
  readWorkflowRetryMetadata((step.metadata as Record<string, unknown> | null)?.workflowRetry);
const retryKey = (stepRunId: string, retryNumber: number) => `workflow-step-retry:${stepRunId}:${retryNumber}`;

async function seedImmediateRetry(opts: {
  maxRetries?: number; retryState?: "waiting" | "dispatching"; retryDelaySeconds?: number;
  qaStepPatch?: Record<string, unknown>;
} = {}) {
  const f = await agentArtifactFixture();
  const db = f.db;
  const maxRetries = opts.maxRetries ?? 2;
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run!.workflowId));
  const steps = (definition!.stepsJson as Array<Record<string, unknown>>).map((step) => step.id === "qa"
    ? { ...step, type: "agent", agentId: f.agentId, onFailure: "retry", maxRetries,
      graphRetryDelaySeconds: opts.retryDelaySeconds ?? 0, ...(opts.qaStepPatch ?? {}) }
    : step);
  await db.update(workflowDefinitions).set({ stepsJson: steps }).where(eq(workflowDefinitions.id, definition!.id));

  // The fixture's hand-made runs must be finished so the retry wake finds a free agent.
  const now = new Date();
  await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: now, updatedAt: now })
    .where(and(eq(heartbeatRuns.companyId, f.companyId), inArray(heartbeatRuns.status, ["queued", "running"])));
  await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: now, updatedAt: now })
    .where(and(eq(agentWakeupRequests.companyId, f.companyId),
      inArray(agentWakeupRequests.status, ["queued", "claimed", "deferred_issue_execution"])));
  await db.update(issues).set({
    status: "todo", executionRunId: null, checkoutRunId: null, executionAgentNameKey: null,
    executionLockedAt: null, startedAt: null, completedAt: null, cancelledAt: null, updatedAt: now,
  }).where(eq(issues.id, f.calls.qa.issueId));
  await db.update(workflowStepRuns).set({
    status: "pending", retryCount: 1, startedAt: null, completedAt: null,
    lastDispatchRequestId: null, lastDispatchAttemptAt: null, lastDispatchAcceptedAt: null,
    lastDispatchErrorAt: null, lastDispatchErrorSummary: null,
    metadata: {
      workflowRetry: {
        state: opts.retryState ?? "waiting", retryNumber: 1, maxRetries,
        nextEligibleAt: new Date(now.getTime() - 60_000).toISOString(),
        sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: "boom",
      },
    },
  }).where(eq(workflowStepRuns.id, f.qaId));
  return { f, db, runId: f.runId, stepRunId: f.qaId, issueId: f.calls.qa.issueId, maxRetries };
}

async function dispatchDueRetry(w: World) {
  await reconcileDueWorkflowStepRetries(w.db);
  const step = await readStep(w.db, w.stepRunId);
  const [wake] = await w.db.select().from(agentWakeupRequests)
    .where(eq(agentWakeupRequests.idempotencyKey, retryKey(w.stepRunId, 1)));
  expect(wake, "retry wake").toBeTruthy();
  const runs = await w.db.select().from(heartbeatRuns)
    .where(eq(heartbeatRuns.wakeupRequestId, wake!.id));
  expect(runs, "exactly one run for the retry wake").toHaveLength(1);
  return { step, wake: wake!, run: runs[0]! };
}

function callTool(w: World, heartbeatRunId: string, toolName = "local-qa", parameters?: unknown) {
  return executeAgentArtifactTool({
    db: w.db, companyId: w.f.companyId, agentId: w.f.agentId, toolName,
    parameters: parameters ?? { content: w.f.content, assetsDir: w.f.assetsDir, section: "tech-blog" },
    requestId: randomUUID(), heartbeatRunId,
  }, executeCoreWorkflowTool);
}

async function ensureRunning(w: World, run: typeof heartbeatRuns.$inferSelect) {
  if (run.status === "running") return run;
  const claimed = await claimHeartbeatWithRecoveryGuard(w.db, run, new Date());
  expect(claimed, "queued retry run can be claimed").toBeTruthy();
  return claimed!;
}

async function loseRun(w: World, heartbeatRunId: string, wakeId: string) {
  const lostStartedAt = new Date(Date.now() - 10 * 60_000);
  const lostFinishedAt = new Date(lostStartedAt.getTime() + 60_000);
  const dispatchingAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const step = await readStep(w.db, w.stepRunId);
  const metadata = { ...(step.metadata as Record<string, unknown>), workflowRetryDispatchingAt: dispatchingAt };
  await w.db.update(workflowStepRuns).set({ metadata }).where(eq(workflowStepRuns.id, w.stepRunId));
  await w.db.update(heartbeatRuns).set({
    status: "failed", startedAt: lostStartedAt, finishedAt: lostFinishedAt, error: "process lost",
  }).where(eq(heartbeatRuns.id, heartbeatRunId));
  await w.db.update(agentWakeupRequests).set({
    status: "failed", finishedAt: lostFinishedAt, error: "process lost", updatedAt: lostFinishedAt,
  }).where(eq(agentWakeupRequests.id, wakeId));
}

// A real immediate retry that stored a tool result: the run is still live and the step
// is running. "issueStatus" is applied after the tool call only for the non-wakeable
// states; "in_progress" keeps the issue recoverable on purpose (the S1-17 revert path).
async function dispatchImmediateRetryWithToolResult(opts: { maxRetries?: number } = {}) {
  const w = await seedImmediateRetry({ maxRetries: opts.maxRetries });
  const { run: dispatchedRun, wake } = await dispatchDueRetry(w);
  const run = await ensureRunning(w, dispatchedRun);
  expect((await callTool(w, run.id)).status).toBe(200);
  const before = await readStep(w.db, w.stepRunId);
  expect(before.status).toBe("running");
  expect((before.metadata as Record<string, unknown>).toolResult).toBeTruthy();
  return { w, run, wake };
}

// The run is then lost while its issue already moved to a state the retry can no longer
// wake, and no settlement sync happens.
async function loseRunAfterStoredToolResult(opts: { issueStatus: "done" | "blocked" | "cancelled" | "in_review" | "in_progress"; maxRetries?: number }) {
  const { w, run, wake } = await dispatchImmediateRetryWithToolResult({ maxRetries: opts.maxRetries });
  if (opts.issueStatus !== "in_progress") {
    await w.db.update(issues).set({
      status: opts.issueStatus,
      ...(opts.issueStatus === "done" ? { completedAt: new Date() } : {}),
    }).where(eq(issues.id, w.issueId));
  }
  await loseRun(w, run.id, wake.id);
  await sweepOrphanedLocks(w.db, { now: new Date(), graceMs: 120_000 });
  return w;
}

async function wakesWithRetryNumber(w: World, retryNumber: number) {
  return w.db.select().from(agentWakeupRequests)
    .where(eq(agentWakeupRequests.idempotencyKey, retryKey(w.stepRunId, retryNumber)));
}

async function runsForWake(w: World, wakeId: string) {
  return w.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, wakeId));
}

async function orphanRevertEvents(w: World) {
  return w.db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowStepRunId, w.stepRunId),
    eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_reverted"),
  ));
}

async function orphanClearedEvents(w: World) {
  return w.db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowStepRunId, w.stepRunId),
    eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_cleared"),
  ));
}

describe("S1-18 immediate retry artifact tool binding (real DB, real dispatch)", () => {
  it("A: free agent due retry dispatches one run; the artifact tool call succeeds and stores the result", async () => {
    const w = await seedImmediateRetry();
    const { step, run: dispatchedRun } = await dispatchDueRetry(w);
    const run = await ensureRunning(w, dispatchedRun);
    expect(step.status).toBe("pending");
    expect(retryOf(step)).toMatchObject({ state: "dispatching", retryNumber: 1 });
    expect(run.status).toBe("running");

    const response = await callTool(w, run.id);
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const after = await readStep(w.db, w.stepRunId);
    expect(after.status).toBe("running");
    expect(after.startedAt).toEqual(run.startedAt);
    expect(after.completedAt).toBeNull();
    expect(after.lastDispatchRequestId).not.toBeNull();
    expect(after.metadata.toolResult).toMatchObject({ success: true });
    expect(after.metadata.toolArtifactReceipt).toBeTruthy();
    expect(await readIssue(w.db, w.issueId)).toMatchObject({ status: "in_progress", executionRunId: run.id });
  });

  it("B: a second call of the same run works like any running step", async () => {
    const w = await seedImmediateRetry();
    const { run: dispatchedRun } = await dispatchDueRetry(w);
    const run = await ensureRunning(w, dispatchedRun);
    const first = await callTool(w, run.id);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const firstRequestId = (await readStep(w.db, w.stepRunId)).lastDispatchRequestId;

    const second = await callTool(w, run.id);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const after = await readStep(w.db, w.stepRunId);
    expect(after.status).toBe("running");
    expect(after.lastDispatchRequestId).not.toBe(firstRequestId);
    expect(after.metadata.toolResult).toMatchObject({ success: true });
  });

  it("C: pending retries that do not own this dispatch are refused without any change", async () => {
    const scenarios = [
      "waiting", "no-retry", "malformed", "other-run", "null-execution-run",
      "other-generation", "cancelled-run", "heartbeat-without-step",
    ] as const;
    for (const scenario of scenarios) {
      const w = await seedImmediateRetry();
      const { run: dispatchedRun, wake } = await dispatchDueRetry(w);
      const run = await ensureRunning(w, dispatchedRun);
      const before = await readStep(w.db, w.stepRunId);
      let callerHeartbeatId = run.id;
      let expectedMetadata = before.metadata;

      if (scenario === "waiting") {
        expectedMetadata = { ...(before.metadata as Record<string, unknown>),
          workflowRetry: { ...(retryOf(before) as object), state: "waiting" } };
        await w.db.update(workflowStepRuns).set({ metadata: expectedMetadata }).where(eq(workflowStepRuns.id, w.stepRunId));
      } else if (scenario === "no-retry") {
        expectedMetadata = {};
        await w.db.update(workflowStepRuns).set({ metadata: expectedMetadata }).where(eq(workflowStepRuns.id, w.stepRunId));
      } else if (scenario === "malformed") {
        expectedMetadata = { workflowRetry: { state: "dispatching", retryNumber: "x" } };
        await w.db.update(workflowStepRuns).set({ metadata: expectedMetadata }).where(eq(workflowStepRuns.id, w.stepRunId));
      } else if (scenario === "other-run" || scenario === "heartbeat-without-step") {
        const [other] = await w.db.insert(heartbeatRuns).values({
          companyId: w.f.companyId, agentId: w.f.agentId, issueId: w.issueId,
          workflowStepRunId: scenario === "other-run" ? w.stepRunId : null,
          workflowExecutionGeneration: before.executionGeneration,
          status: "running", startedAt: new Date(), invocationSource: "test",
        }).returning();
        callerHeartbeatId = other!.id;
      } else if (scenario === "null-execution-run") {
        await w.db.update(issues).set({ executionRunId: null }).where(eq(issues.id, w.issueId));
      } else if (scenario === "other-generation") {
        await w.db.update(workflowStepRuns).set({ executionGeneration: before.executionGeneration + 1 })
          .where(eq(workflowStepRuns.id, w.stepRunId));
      } else if (scenario === "cancelled-run") {
        await w.db.update(workflowRuns).set({ status: "cancelled" }).where(eq(workflowRuns.id, w.runId));
      }

      const response = await callTool(w, callerHeartbeatId);
      expect(response.status, `${scenario}: ${JSON.stringify(response.body)}`).toBe(422);
      expect(response.body.error, scenario).toBe("artifact_tool_step_binding_required");
      const after = await readStep(w.db, w.stepRunId);
      expect(after.status, scenario).toBe("pending");
      expect(after.startedAt, scenario).toBeNull();
      expect(after.lastDispatchRequestId, scenario).toBeNull();
      expect(after.metadata, scenario).toEqual(expectedMetadata);
      expect(after.metadata.toolInvocation, scenario).toBeUndefined();
      expect((await readIssue(w.db, w.issueId)).executionRunId, scenario)
        .toBe(scenario === "null-execution-run" ? null : run.id);
      expect(wake.id, scenario).toBeTruthy();
    }
  });

  it("D: a refusal after the move rolls the step back to pending", async () => {
    const w = await seedImmediateRetry();
    const { run: dispatchedRun } = await dispatchDueRetry(w);
    const run = await ensureRunning(w, dispatchedRun);
    const before = await readStep(w.db, w.stepRunId);

    const response = await callTool(w, run.id, "unregistered-tool", {});
    expect(response.status).toBe(422);
    expect(response.body.error).toBe("artifact_contract_required");

    const after = await readStep(w.db, w.stepRunId);
    expect(after.status).toBe("pending");
    expect(after.startedAt).toBeNull();
    expect(after.completedAt).toBeNull();
    expect(after.metadata).toEqual(before.metadata);
  });

  it("E: after the tool call the run succeeds, fails with a retry left, or fails for the last time", async () => {
    const success = await seedImmediateRetry();
    const successDispatch = await dispatchDueRetry(success);
    const successRun = await ensureRunning(success, successDispatch.run);
    expect((await callTool(success, successRun.id)).status).toBe(200);
    const successAt = new Date();
    await success.db.update(agentWakeupRequests).set({ status: "completed", finishedAt: successAt, updatedAt: successAt })
      .where(eq(agentWakeupRequests.id, successDispatch.wake.id));
    await success.db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: successAt })
      .where(eq(heartbeatRuns.id, successDispatch.run.id));
    await issueService(success.db).update(success.issueId, { status: "done" });
    const completed = await readStep(success.db, success.stepRunId);
    expect(completed.status).toBe("completed");
    expect(completed.completedAt).not.toBeNull();
    expect(completed.metadata.workflowRetry).toBeUndefined();

    const retryLeft = await seedImmediateRetry({ maxRetries: 2, retryDelaySeconds: 3600 });
    const retryLeftDispatch = await dispatchDueRetry(retryLeft);
    const retryLeftRun = await ensureRunning(retryLeft, retryLeftDispatch.run);
    expect((await callTool(retryLeft, retryLeftRun.id)).status).toBe(200);
    const failedAt = new Date();
    await retryLeft.db.update(agentWakeupRequests).set({ status: "completed", finishedAt: failedAt, updatedAt: failedAt })
      .where(eq(agentWakeupRequests.id, retryLeftDispatch.wake.id));
    await retryLeft.db.update(heartbeatRuns).set({ status: "failed", finishedAt: failedAt, error: "retry 1 failed" })
      .where(eq(heartbeatRuns.id, retryLeftDispatch.run.id));
    await issueService(retryLeft.db).update(retryLeft.issueId, { status: "blocked" });
    const pending = await readStep(retryLeft.db, retryLeft.stepRunId);
    expect(pending.status).toBe("pending");
    expect(pending.retryCount).toBe(2);
    expect(retryOf(pending)).toMatchObject({ state: "waiting", retryNumber: 2, maxRetries: 2 });

    const last = await seedImmediateRetry({ maxRetries: 1 });
    const lastDispatch = await dispatchDueRetry(last);
    const lastRun = await ensureRunning(last, lastDispatch.run);
    expect((await callTool(last, lastRun.id)).status).toBe(200);
    const lastFailedAt = new Date();
    await last.db.update(agentWakeupRequests).set({ status: "completed", finishedAt: lastFailedAt, updatedAt: lastFailedAt })
      .where(eq(agentWakeupRequests.id, lastDispatch.wake.id));
    await last.db.update(heartbeatRuns).set({ status: "failed", finishedAt: lastFailedAt, error: "retry 1 failed" })
      .where(eq(heartbeatRuns.id, lastDispatch.run.id));
    await issueService(last.db).update(last.issueId, { status: "blocked" });
    const exhausted = await readStep(last.db, last.stepRunId);
    expect(exhausted.status).toBe("failed");
    expect(exhausted.retryCount).toBe(1);
    expect(exhausted.metadata.workflowRetry).toBeUndefined();
    expect(exhausted.metadata.workflowRetryExhaustion).toEqual({ attempts: 2, maxRetries: 1 });
  });

  it("F: a lost run is brought back once by S1-17 and the next run can use the tool again", async () => {
    const w = await seedImmediateRetry();
    const { run: dispatchedRun, wake } = await dispatchDueRetry(w);
    const run = await ensureRunning(w, dispatchedRun);
    expect((await callTool(w, run.id)).status).toBe(200);

    await loseRun(w, run.id, wake.id);
    const swept = await sweepOrphanedLocks(w.db, { now: new Date(), graceMs: 120_000 });
    expect(swept.releasedIssues.map((released) => released.issueId)).toContain(w.issueId);
    await reconcileWorkflow(w.db, { timeoutMinutes: 60 });

    const recovered = await readStep(w.db, w.stepRunId);
    expect(recovered.status).toBe("pending");
    expect(recovered.startedAt).toBeNull();
    expect(retryOf(recovered)).toMatchObject({ state: "dispatching", retryNumber: 1 });
    const wakes = await w.db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, retryKey(w.stepRunId, 1)));
    expect(wakes).toHaveLength(2);
    const nextRun = (await w.db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.wakeupRequestId, wakes.find((row) => row.id !== wake.id)!.id)))[0]!;
    const runningNext = await ensureRunning(w, nextRun);
    expect(runningNext.status).toBe("running");

    const response = await callTool(w, runningNext.id);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await readStep(w.db, w.stepRunId)).status).toBe("running");

    // One loss, one recovery: another pass must not create a third wake.
    await reconcileWorkflow(w.db, { timeoutMinutes: 60 });
    expect(await w.db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, retryKey(w.stepRunId, 1)))).toHaveLength(2);
  });

  it("H: a lost run whose issue is done settles the step to completed with no new wake", async () => {
    const w = await loseRunAfterStoredToolResult({ issueStatus: "done" });

    await reconcileDueWorkflowStepRetries(w.db);

    const after = await readStep(w.db, w.stepRunId);
    expect(after.status).toBe("completed");
    expect(after.completedAt).not.toBeNull();
    expect(after.metadata.workflowRetry).toBeUndefined();
    expect(await wakesWithRetryNumber(w, 1)).toHaveLength(1);
    expect(await wakesWithRetryNumber(w, 2)).toHaveLength(0);
  });

  it("H: a lost run whose issue is blocked counts one more attempt and dispatches it", async () => {
    const w = await loseRunAfterStoredToolResult({ issueStatus: "blocked" });

    await reconcileDueWorkflowStepRetries(w.db);

    const after = await readStep(w.db, w.stepRunId);
    expect(after.status).toBe("pending");
    expect(after.retryCount).toBe(2);
    expect(retryOf(after)).toMatchObject({ state: "dispatching", retryNumber: 2, maxRetries: 2 });
    const wakes = await wakesWithRetryNumber(w, 2);
    expect(wakes).toHaveLength(1);
    expect(await runsForWake(w, wakes[0]!.id)).toHaveLength(1);
  });

  it("H: a lost run whose issue is cancelled counts one more attempt and leaves the retry waiting", async () => {
    const w = await loseRunAfterStoredToolResult({ issueStatus: "cancelled" });

    await reconcileDueWorkflowStepRetries(w.db);

    const after = await readStep(w.db, w.stepRunId);
    expect(after.status).toBe("pending");
    expect(after.retryCount).toBe(2);
    expect(retryOf(after)).toMatchObject({ state: "waiting", retryNumber: 2, maxRetries: 2 });
    expect(await wakesWithRetryNumber(w, 1)).toHaveLength(1);
    expect(await wakesWithRetryNumber(w, 2)).toHaveLength(0);
  });

  it("H: a lost run whose issue is in_review counts one more attempt and leaves the retry waiting", async () => {
    const w = await loseRunAfterStoredToolResult({ issueStatus: "in_review" });

    await reconcileDueWorkflowStepRetries(w.db);

    const after = await readStep(w.db, w.stepRunId);
    expect(after.status).toBe("pending");
    expect(after.retryCount).toBe(2);
    expect(retryOf(after)).toMatchObject({ state: "waiting", retryNumber: 2, maxRetries: 2 });
    expect(await wakesWithRetryNumber(w, 1)).toHaveLength(1);
    expect(await wakesWithRetryNumber(w, 2)).toHaveLength(0);
  });

  it("H: a lost run whose issue is blocked with no retries left ends failed with the exhaustion record", async () => {
    const w = await loseRunAfterStoredToolResult({ issueStatus: "blocked", maxRetries: 1 });

    await reconcileDueWorkflowStepRetries(w.db);

    const after = await readStep(w.db, w.stepRunId);
    expect(after.status).toBe("failed");
    expect(after.retryCount).toBe(1);
    expect(after.metadata.workflowRetry).toBeUndefined();
    expect(after.metadata.workflowRetryExhaustion).toEqual({ attempts: 2, maxRetries: 1 });
    expect(await wakesWithRetryNumber(w, 2)).toHaveLength(0);
  });

  it("I: a failing settlement sync keeps the dispatching retry, reports the run failed, and other runs of the pass are still handled", async () => {
    // Both worlds are dispatched first and only then lost, so no interleaved reconcile
    // pass settles one of them before the armed pass below.
    const blocked = await dispatchImmediateRetryWithToolResult();
    const recoverable = await dispatchImmediateRetryWithToolResult();
    await blocked.w.db.update(issues).set({ status: "blocked" }).where(eq(issues.id, blocked.w.issueId));
    await loseRun(blocked.w, blocked.run.id, blocked.wake.id);
    await loseRun(recoverable.w, recoverable.run.id, recoverable.wake.id);
    await sweepOrphanedLocks(blocked.w.db, { now: new Date(), graceMs: 120_000 });

    syncStateProbe.calls.length = 0;
    syncStateProbe.failOnceForRunId = blocked.w.runId;
    const first = await reconcileDueWorkflowStepRetries(blocked.w.db);

    const kept = await readStep(blocked.w.db, blocked.w.stepRunId);
    expect(kept.status).toBe("running");
    expect(retryOf(kept)).toMatchObject({ state: "dispatching", retryNumber: 1, maxRetries: 2 });
    expect((kept.metadata as Record<string, unknown>).workflowRetryDispatchingAt).toBeTruthy();
    const failed = first.find((result) => result.runId === blocked.w.runId && result.action === "failed");
    expect(failed, JSON.stringify(first)).toBeTruthy();
    expect(failed!.reason).toContain("orphan retry revert error");

    expect(first).toContainEqual({
      runId: recoverable.w.runId, action: "recovered",
      reason: "orphaned dispatching workflow retry reverted to waiting",
    });
    // The recoverable issue was released to todo by the sweep, so the reverted retry is
    // re-dispatched within the same pass, exactly like test F.
    const recoverableStep = await readStep(recoverable.w.db, recoverable.w.stepRunId);
    expect(recoverableStep.status).toBe("pending");
    expect(retryOf(recoverableStep)).toMatchObject({ state: "dispatching", retryNumber: 1, maxRetries: 2 });

    // The next pass settles the step instead of leaving it running without a retry record.
    await reconcileDueWorkflowStepRetries(blocked.w.db);
    const settled = await readStep(blocked.w.db, blocked.w.stepRunId);
    expect(settled.status).toBe("pending");
    expect(settled.retryCount).toBe(2);
    expect(retryOf(settled)).toMatchObject({ state: "dispatching", retryNumber: 2, maxRetries: 2 });
  });

  it("J: a live heartbeat or open wake on the lost step means no sync and no change", async () => {
    // The live signal is inserted before the second world's seeding reconcile so the
    // interleaved pass cannot settle the first world's lost step either.
    const withHeartbeat = await loseRunAfterStoredToolResult({ issueStatus: "blocked" });
    await withHeartbeat.db.insert(heartbeatRuns).values({
      companyId: withHeartbeat.f.companyId, agentId: withHeartbeat.f.agentId,
      workflowStepRunId: withHeartbeat.stepRunId, issueId: withHeartbeat.issueId,
      status: "running", startedAt: new Date(), invocationSource: "test",
    });
    const withWake = await loseRunAfterStoredToolResult({ issueStatus: "cancelled" });
    await withWake.db.insert(agentWakeupRequests).values({
      companyId: withWake.f.companyId, agentId: withWake.f.agentId, source: "test", status: "queued",
      workflowRunId: withWake.runId, workflowStepRunId: withWake.stepRunId,
      issueId: withWake.issueId, requestKind: "workflow_resume",
    });

    syncStateProbe.calls.length = 0;
    await reconcileDueWorkflowStepRetries(withHeartbeat.db);

    for (const lost of [withHeartbeat, withWake]) {
      const step = await readStep(lost.db, lost.stepRunId);
      const meta = step.metadata as Record<string, unknown>;
      expect(step.status).toBe("running");
      expect(retryOf(step)).toMatchObject({ state: "dispatching", retryNumber: 1, maxRetries: 2 });
      expect(meta.workflowRetryDispatchingAt).toBeTruthy();
      expect(syncStateProbe.calls).not.toContain(lost.runId);
    }
  });

  // ── fk_e729c12a28a4: a running step with an issue never loses its retry ──
  //
  // P1 (1): the settlement sync can resolve without moving a running step — a QA-gate
  // step whose issue is done without an official verdict is kept at running by the
  // validation rule, and a graphWorkProductRequired step with no registered work product
  // is held at running by the dependency gate. The orphan pass must revert such a step
  // to waiting (pending + a waiting retry) instead of clearing the mark.

  it("K: a lost QA-gate step whose done issue has no verdict is reverted to waiting with its retry", async () => {
    const w = await seedImmediateRetry({ qaStepPatch: { type: "qa" } });
    const { run: dispatchedRun, wake } = await dispatchDueRetry(w);
    const run = await ensureRunning(w, dispatchedRun);
    expect((await callTool(w, run.id)).status).toBe(200);
    // The issue is done with no official verdict, so the settlement sync that runs
    // before the revert deliberately leaves the step at running.
    await w.db.update(issues).set({ status: "done", completedAt: new Date() })
      .where(eq(issues.id, w.issueId));
    await loseRun(w, run.id, wake.id);
    await sweepOrphanedLocks(w.db, { now: new Date(), graceMs: 120_000 });

    await reconcileDueWorkflowStepRetries(w.db);

    const after = await readStep(w.db, w.stepRunId);
    // Red at cececce38: running with the mark cleared. The mark must survive.
    expect(after.status).toBe("pending");
    expect(after.startedAt).toBeNull();
    expect(retryOf(after)).toMatchObject({ retryNumber: 1, maxRetries: 2 });
    // The revert itself went running -> pending + waiting, and never cleared.
    const reverted = await orphanRevertEvents(w);
    expect(reverted).toHaveLength(1);
    expect(reverted[0]!.fromStatus).toBe("running");
    expect(reverted[0]!.toStatus).toBe("pending");
    expect(await orphanClearedEvents(w)).toHaveLength(0);
    // Acceptance C (done state): the same pass re-dispatched the preserved retry exactly
    // once through the existing bounded retry wake path (the issue is resumable for a
    // retry wake); the next pass adds no further wake while that run is live.
    expect(retryOf(after)!.state).toBe("dispatching");
    const wakes = await wakesWithRetryNumber(w, 1);
    expect(wakes).toHaveLength(2);
    expect(await runsForWake(w, wakes.find((row) => row.id !== wake.id)!.id)).toHaveLength(1);
    await reconcileDueWorkflowStepRetries(w.db);
    expect(await wakesWithRetryNumber(w, 1)).toHaveLength(2);
    expect(retryOf(await readStep(w.db, w.stepRunId))!.state).toBe("dispatching");
  });

  it("K: a lost step held at running by the work-product gate is reverted to waiting with its retry", async () => {
    const w = await seedImmediateRetry({ qaStepPatch: { graphWorkProductRequired: true } });
    const { run: dispatchedRun, wake } = await dispatchDueRetry(w);
    const run = await ensureRunning(w, dispatchedRun);
    expect((await callTool(w, run.id)).status).toBe(200);
    // The issue is done but the required work product was never registered, so the
    // settlement sync holds the step at running through the dependency gate.
    await w.db.update(issues).set({ status: "done", completedAt: new Date() })
      .where(eq(issues.id, w.issueId));
    await loseRun(w, run.id, wake.id);
    await sweepOrphanedLocks(w.db, { now: new Date(), graceMs: 120_000 });

    await reconcileDueWorkflowStepRetries(w.db);

    const after = await readStep(w.db, w.stepRunId);
    // Red at cececce38: running with the mark cleared. The mark must survive.
    expect(after.status).toBe("pending");
    expect(after.startedAt).toBeNull();
    expect(retryOf(after)).toMatchObject({ retryNumber: 1, maxRetries: 2 });
    const reverted = await orphanRevertEvents(w);
    expect(reverted).toHaveLength(1);
    expect(reverted[0]!.fromStatus).toBe("running");
    expect(reverted[0]!.toStatus).toBe("pending");
    expect(await orphanClearedEvents(w)).toHaveLength(0);
    // Acceptance C (done state): same shape as the QA-gate variant above.
    expect(retryOf(after)!.state).toBe("dispatching");
    const wakes = await wakesWithRetryNumber(w, 1);
    expect(wakes).toHaveLength(2);
    expect(await runsForWake(w, wakes.find((row) => row.id !== wake.id)!.id)).toHaveLength(1);
    await reconcileDueWorkflowStepRetries(w.db);
    expect(await wakesWithRetryNumber(w, 1)).toHaveLength(2);
    expect(retryOf(await readStep(w.db, w.stepRunId))!.state).toBe("dispatching");
  });

  // P1 (2): the issue status changes between the settlement helper's unlocked read and
  // the locked revert. The helper has already read todo (so no settlement sync runs);
  // the revert re-reads the issue after the change. A running step that has an issue
  // still goes back to waiting — the mark is never cleared while an issue exists.
  for (const status of ["done", "blocked", "cancelled", "in_review"] as const) {
    it(`L: an issue that turns ${status} between the pre-read and the locked revert is never cleared`, async () => {
      const w = await seedImmediateRetry();
      const { run: dispatchedRun, wake } = await dispatchDueRetry(w);
      const run = await ensureRunning(w, dispatchedRun);
      expect((await callTool(w, run.id)).status).toBe(200);
      await loseRun(w, run.id, wake.id);
      await sweepOrphanedLocks(w.db, { now: new Date(), graceMs: 120_000 });
      // The sweep released the lost run's issue back to todo: the helper reads todo and
      // skips the settlement sync; the revert below then blocks on the run row lock.
      expect((await readIssue(w.db, w.issueId)).status).toBe("todo");
      const runId = (await readStep(w.db, w.stepRunId)).workflowRunId;
      let pass: Promise<unknown> | null = null;
      await w.db.transaction(async (tx) => {
        await tx.select({ id: workflowRuns.id }).from(workflowRuns)
          .where(eq(workflowRuns.id, runId)).for("update");
        pass = reconcileDueWorkflowStepRetries(w.db, new Date());
        // Deterministic race: wait until the revert is blocked on our row lock — the
        // helper's unlocked issue read has then already happened — then flip the issue.
        const [self] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        await vi.waitFor(async () => {
          const waiting = await tx.execute<{ pid: number }>(sql`select pid from pg_stat_activity
            where datname = current_database() and ${Number(self!.pid)} = any(pg_blocking_pids(pid))`);
          expect(waiting.length).toBeGreaterThan(0);
        }, { timeout: 10_000 });
        await tx.update(issues).set({
          status,
          ...(status === "done" ? { completedAt: new Date() } : {}),
        }).where(eq(issues.id, w.issueId));
      });
      await pass;

      const after = await readStep(w.db, w.stepRunId);
      // Red at cececce38: running with the mark cleared. The mark must survive.
      expect(after.status).toBe("pending");
      expect(after.startedAt).toBeNull();
      expect(retryOf(after)).toMatchObject({ retryNumber: 1, maxRetries: 2 });
      // The revert itself went running -> pending + waiting, and never cleared.
      const reverted = await orphanRevertEvents(w);
      expect(reverted).toHaveLength(1);
      expect(reverted[0]!.fromStatus).toBe("running");
      expect(reverted[0]!.toStatus).toBe("pending");
      expect(await orphanClearedEvents(w)).toHaveLength(0);

      if (status === "cancelled" || status === "in_review") {
        // Acceptance B/C: the step ends the pass waiting and keeps waiting for an issue
        // state that can still change; no wake and no agent start while it does.
        expect(retryOf(after)!.state).toBe("waiting");
        expect(await wakesWithRetryNumber(w, 1)).toHaveLength(1);
        await reconcileDueWorkflowStepRetries(w.db);
        const still = await readStep(w.db, w.stepRunId);
        expect(still.status).toBe("pending");
        expect(retryOf(still)!.state).toBe("waiting");
        expect(await wakesWithRetryNumber(w, 1)).toHaveLength(1);
      } else {
        // done/blocked: the revert went back to waiting and the same pass re-dispatched
        // the preserved retry exactly once (the existing bounded retry wake path, the
        // same designed behavior as H blocked); the next pass adds no further wake.
        expect(retryOf(after)!.state).toBe("dispatching");
        const wakes = await wakesWithRetryNumber(w, 1);
        expect(wakes).toHaveLength(2);
        expect(await runsForWake(w, wakes.find((row) => row.id !== wake.id)!.id)).toHaveLength(1);
        await reconcileDueWorkflowStepRetries(w.db);
        expect(await wakesWithRetryNumber(w, 1)).toHaveLength(2);
        expect(retryOf(await readStep(w.db, w.stepRunId))!.state).toBe("dispatching");
      }
    });
  }
});
