// S1-18: a retry that started at once must be able to use the artifact tools.
// Real dispatch: reconcileDueWorkflowStepRetries creates the run for a free agent while the
// step stays pending with retry state `dispatching`; the first artifact tool call binds it.
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, heartbeatRuns, issues, workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperwork/db";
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

async function seedImmediateRetry(opts: { maxRetries?: number; retryState?: "waiting" | "dispatching"; retryDelaySeconds?: number } = {}) {
  const f = await agentArtifactFixture();
  const db = f.db;
  const maxRetries = opts.maxRetries ?? 2;
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run!.workflowId));
  const steps = (definition!.stepsJson as Array<Record<string, unknown>>).map((step) => step.id === "qa"
    ? { ...step, type: "agent", agentId: f.agentId, onFailure: "retry", maxRetries,
      graphRetryDelaySeconds: opts.retryDelaySeconds ?? 0 }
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
});