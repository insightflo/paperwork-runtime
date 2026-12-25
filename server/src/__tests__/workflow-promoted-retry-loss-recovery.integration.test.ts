// server/src/__tests__/workflow-promoted-retry-loss-recovery.integration.test.ts
//
// [purpose] S1-17 regression: a promoted retry whose run and wake are lost without a
//   settlement must not leave its step running for ever. PR 1683 made the queued-wake
//   promotion move the step pending → running; since then the dispatching-orphan branch
//   of retry-reconciler only CLEARED the retry metadata of a running step, so the step
//   stayed running without any live execution and nothing ever restarted the retry.
// [seed contract] the retry is dispatched by the real retry reconciler (the wake is
//   queued while the agent is busy on the same mission) and promoted by the real queue
//   promotion (heartbeat-followup-queue → heartbeat-followup-promotion), which is the
//   exact code path that moved the step to running. The loss only marks the promoted
//   run failed with finishedAt older than the sweeper's 120 s and its wake failed, and
//   backdates the durable workflowRetryDispatchingAt past the 5 min orphan grace.
// [recovery contract] only the real periodic jobs run afterwards: sweepOrphanedLocks
//   (heartbeat-orphan-lock-sweeper) and reconcileWorkflow / reconcileDueWorkflowStepRetries
//   (the retry pass of reconcileWorkflow). No direct syncWorkflowRunState anywhere.
// [finalization flag] every test here runs with instanceSettings
//   experimental.enableHeartbeatFinalizationV1 = false (legacy liveness), except the one
//   test that flips it to true to cover the v1 unsettled-terminal-run case and restores it.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings, issues,
  missions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat.js";
import {
  promoteQueuedWakeupRequest as promoteQueuedViaQueue,
  type HeartbeatFollowupQueueDeps,
} from "../services/heartbeat-followup-queue.js";
import {
  promoteQueuedWakeupRequest as promoteFollowup,
  type HeartbeatFollowupPromotionDeps,
} from "../services/heartbeat-followup-promotion.js";
import { ISSUE_RUN_START_STATUSES, PROMOTED_REJECT_ISSUE_STATUSES } from "../services/heartbeat-queue-lifecycle.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { budgetService } from "../services/budgets.js";
import { sweepOrphanedLocks } from "../services/heartbeat-orphan-lock-sweeper.js";
import { reconcileDueWorkflowStepRetries, reconcileWorkflow } from "../services/workflow/reconciler.js";
import { readWorkflowRetryMetadata } from "../services/workflow/retry-policy.js";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip promoted retry loss tests: ${support.reason ?? "unsupported"}`);

vi.setConfig({ testTimeout: 60_000 });

const SWEEP_GRACE_MS = 120_000;
// 10 minutes: past the 5 min orphan dispatching grace and the sweeper's 120 s grace.
const LOSS_BACKDATE_MS = 10 * 60_000;

const retryWakeKey = (stepRunId: string, retryNumber: number) => `workflow-step-retry:${stepRunId}:${retryNumber}`;

describeEP("a lost promoted retry is recovered by only the periodic jobs", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let companyId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("promoted-retry-loss-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "PromotedRetryLossCo", status: "active" });
    // Explicit legacy finalization flag: these tests state they run with v1 disabled.
    await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb.cleanup(); });

  function promotionDeps(): HeartbeatFollowupPromotionDeps {
    return {
      deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
      issueRunStartStatuses: [...ISSUE_RUN_START_STATUSES],
      enrichWakeContextSnapshot: ({ contextSnapshot }) => ({
        contextSnapshot, issueIdFromPayload: null, commentIdFromPayload: null, taskKey: null, wakeCommentId: null,
      }),
      resolveSessionBeforeForWakeup: async () => null,
    };
  }
  function queueDeps(): HeartbeatFollowupQueueDeps {
    return {
      db,
      deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
      promotedRejectIssueStatuses: PROMOTED_REJECT_ISSUE_STATUSES,
      enrichWakeContextSnapshot: promotionDeps().enrichWakeContextSnapshot,
      isWorkflowStepResumeWake,
      getInvocationBlock: budgetService(db).getInvocationBlock,
      promote: (tx, input) => promoteFollowup(promotionDeps(), tx, input),
    };
  }

  async function readStep(stepRunId: string) {
    const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return row!;
  }
  async function readIssue(issueId: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    return row!;
  }
  async function readWake(wakeId: string) {
    const [row] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
    return row!;
  }
  function retryOf(step: { metadata: unknown }) {
    return readWorkflowRetryMetadata((step.metadata as Record<string, unknown> | null)?.workflowRetry);
  }
  async function wakesWithKey(stepRunId: string, retryNumber: number) {
    return db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, retryWakeKey(stepRunId, retryNumber)));
  }
  async function runsForIssue(issueId: string) {
    return db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, issueId),
    ));
  }
  async function revertEvents(stepRunId: string) {
    return db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.workflowStepRunId, stepRunId),
      eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_reverted"),
    )).orderBy(workflowTransitionEvents.createdAt);
  }

  /**
   * Seeds a promoted retry #1 exactly like the production loss scenario:
   * 1. pending step with a DUE waiting retry and a todo issue;
   * 2. the agent is busy on the same mission, so the real retry reconciler queues the
   *    retry wake (runId null) and marks the retry dispatching;
   * 3. the busy run ends and the real queue promotion turns the wake into a run,
   *    starts the issue (in_progress, checkoutRunId = run) and moves the step to running.
   */
  async function seedPromotedRetry(opts: { maxRetries?: number } = {}) {
    const maxRetries = opts.maxRetries ?? 2;
    const agentId = randomUUID();
    const missionId = randomUUID();
    const workflowId = randomUUID();
    const runId = randomUUID();
    const stepId = `agent-${randomUUID().slice(0, 6)}`;
    const issueId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId, name: `Agent-${stepId}`, role: "worker", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "loss mission", status: "active" });
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId, name: `WF-${stepId}`,
      stepsJson: [{ id: stepId, name: "Worker", agentId, onFailure: "retry", maxRetries, graphRetryDelaySeconds: 1 }],
    });
    await db.insert(workflowRuns).values({
      id: runId, companyId, workflowId, missionId, status: "running", triggeredBy: "test",
      startedAt: new Date(Date.now() - 15 * 60_000),
    });
    await db.insert(issues).values({
      id: issueId, companyId, missionId, identifier: `PRL-${randomUUID().slice(0, 8)}`, title: "promoted retry issue",
      status: "todo", assigneeAgentId: agentId, originKind: "workflow_execution", originRunId: runId,
    });
    await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId, issueId, status: "pending", retryCount: 1, executionGeneration: 3,
      metadata: {
        workflowRetry: {
          state: "waiting", retryNumber: 1, maxRetries,
          nextEligibleAt: new Date(Date.now() - 60_000).toISOString(),
          sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: "boom",
        },
      },
    });
    const [stepRun] = await db.select({ id: workflowStepRuns.id }).from(workflowStepRuns)
      .where(and(eq(workflowStepRuns.workflowRunId, runId), eq(workflowStepRuns.stepId, stepId)));
    const stepRunId = stepRun!.id;
    // The agent is busy on the same mission: the retry wake must stay queued (runId null).
    const [busyRun] = await db.insert(heartbeatRuns).values({
      companyId, agentId, issueId: null, status: "running", invocationSource: "test",
      startedAt: new Date(), contextSnapshot: { missionId },
    }).returning({ id: heartbeatRuns.id });

    // Real dispatch: the retry job queues the wake and marks the retry dispatching.
    await reconcileDueWorkflowStepRetries(db);
    const dispatched = await readStep(stepRunId);
    expect(dispatched.status).toBe("pending");
    expect(retryOf(dispatched)?.state).toBe("dispatching");
    const [wake] = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, retryWakeKey(stepRunId, 1)));
    expect(wake).toMatchObject({ status: "queued", runId: null, workflowStepRunId: stepRunId, issueId });

    // The agent frees up; the real queue promotion turns the wake into a run.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, busyRun!.id));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const promoted = await promoteQueuedViaQueue(queueDeps(), agent!, wake!.id);
    expect(promoted).toMatchObject({ status: "queued", issueId, agentId });
    const step = await readStep(stepRunId);
    expect(step.status).toBe("running");
    expect(step.startedAt).not.toBeNull();
    expect(retryOf(step)?.state).toBe("dispatching");
    const issue = await readIssue(issueId);
    expect(issue.status).toBe("in_progress");
    expect(issue.checkoutRunId).toBe(promoted!.id);
    expect((await readWake(wake!.id)).runId).toBe(promoted!.id);
    // The agent then picks up unrelated work on another mission and stays busy: the
    // recovered retry attempts below are accepted (a queued run bound to the wake and
    // the issue checkout) but are not adapter-started inside this test, exactly like a
    // production agent whose single run slot is occupied. This also keeps the embedded
    // test from spawning real local adapter processes in the background.
    await db.insert(heartbeatRuns).values({
      companyId, agentId, issueId: null, status: "running", invocationSource: "test",
      startedAt: new Date(), contextSnapshot: { missionId: randomUUID() },
    });
    return { agentId, missionId, workflowId, runId, stepId, stepRunId, issueId, wakeId: wake!.id, promotedRunId: promoted!.id };
  }

  /**
   * Loses an attempt: run failed with finishedAt older than the sweeper's 120 s, its wake
   * failed, and the durable workflowRetryDispatchingAt backdated past the orphan grace.
   */
  async function loseAttempt(input: { stepRunId: string; heartbeatRunId: string; wakeId: string }, opts: {
    backdateMs?: number; finalizationVersion?: number; settledAt?: Date | null;
  } = {}) {
    const backdateMs = opts.backdateMs ?? LOSS_BACKDATE_MS;
    const lostStartedAt = new Date(Date.now() - backdateMs);
    const lostFinishedAt = new Date(lostStartedAt.getTime() + 60_000);
    const dispatchingAt = new Date(Date.now() - backdateMs).toISOString();
    const step = await readStep(input.stepRunId);
    const meta = (step.metadata as Record<string, unknown> | null) ?? {};
    await db.update(workflowStepRuns).set({
      metadata: { ...meta, workflowRetryDispatchingAt: dispatchingAt },
    }).where(eq(workflowStepRuns.id, input.stepRunId));
    await db.update(heartbeatRuns).set({
      status: "failed", startedAt: lostStartedAt, finishedAt: lostFinishedAt, error: "process lost",
      ...(opts.finalizationVersion !== undefined ? { finalizationVersion: opts.finalizationVersion } : {}),
      ...(opts.settledAt !== undefined ? { settledAt: opts.settledAt } : {}),
    }).where(eq(heartbeatRuns.id, input.heartbeatRunId));
    await db.update(agentWakeupRequests).set({
      status: "failed", finishedAt: lostFinishedAt, error: "process lost", updatedAt: lostFinishedAt,
    }).where(eq(agentWakeupRequests.id, input.wakeId));
    return dispatchingAt;
  }

  it("a sweep-first: the same retry number runs exactly once more and the step does not stay running without a run", async () => {
    const w = await seedPromotedRetry();
    const dispatchingAt1 = await loseAttempt({ stepRunId: w.stepRunId, heartbeatRunId: w.promotedRunId, wakeId: w.wakeId });

    const swept = await sweepOrphanedLocks(db, { now: new Date(), graceMs: SWEEP_GRACE_MS });
    expect(swept.releasedIssues.map((released) => released.issueId)).toContain(w.issueId);
    expect((await readIssue(w.issueId)).status).toBe("todo");
    expect((await readIssue(w.issueId)).checkoutRunId).toBeNull();

    await reconcileWorkflow(db, { timeoutMinutes: 60 });

    const step = await readStep(w.stepRunId);
    expect(step.status).toBe("pending");
    expect(step.startedAt).toBeNull();
    expect(step.retryCount).toBe(1);
    expect(retryOf(step)).toMatchObject({ state: "dispatching", retryNumber: 1, maxRetries: 2 });
    const events = await revertEvents(w.stepRunId);
    expect(events).toHaveLength(1);
    expect(events[0]!.fromStatus).toBe("running");
    expect(events[0]!.toStatus).toBe("pending");
    expect(events[0]!.idempotencyKey)
      .toBe(`workflow-retry-dispatching-orphan:${w.stepRunId}:1:3:${dispatchingAt1}`);

    // Exactly one more attempt of the same retry number, bound to a live run.
    const wakes = await wakesWithKey(w.stepRunId, 1);
    expect(wakes).toHaveLength(2);
    const liveWake = wakes.find((row) => row.status === "queued")!;
    expect(liveWake).toBeTruthy();
    expect(liveWake.runId).not.toBeNull();
    const runs = await runsForIssue(w.issueId);
    expect(runs.map((row) => row.id).sort()).toEqual([w.promotedRunId, liveWake.runId!].sort());
    expect(runs.map((row) => row.status).sort()).toEqual(["failed", "queued"]);
    const issue = await readIssue(w.issueId);
    expect(issue.status).toBe("in_progress");
    expect(issue.checkoutRunId).toBe(liveWake.runId);

    // Idempotence: another full pass adds no attempt and no event.
    await reconcileWorkflow(db, { timeoutMinutes: 60 });
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(2);
    expect(await runsForIssue(w.issueId)).toHaveLength(2);
    expect(await revertEvents(w.stepRunId)).toHaveLength(1);
  });

  it("a reconcile-first: the first pass only reverts; the start comes in the reconcile pass after the sweep", async () => {
    const w = await seedPromotedRetry();
    const dispatchingAt1 = await loseAttempt({ stepRunId: w.stepRunId, heartbeatRunId: w.promotedRunId, wakeId: w.wakeId });

    // Pass 1 reverts only: the issue is still in_progress so the wake is refused.
    await reconcileWorkflow(db, { timeoutMinutes: 60 });
    let step = await readStep(w.stepRunId);
    expect(step.status).toBe("pending");
    expect(retryOf(step)).toMatchObject({ state: "waiting", retryNumber: 1 });
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(1);
    expect(await runsForIssue(w.issueId)).toHaveLength(1);
    expect((await readIssue(w.issueId)).status).toBe("in_progress");
    const events1 = await revertEvents(w.stepRunId);
    expect(events1).toHaveLength(1);
    expect(events1[0]!.idempotencyKey)
      .toBe(`workflow-retry-dispatching-orphan:${w.stepRunId}:1:3:${dispatchingAt1}`);

    const swept = await sweepOrphanedLocks(db, { now: new Date(), graceMs: SWEEP_GRACE_MS });
    expect(swept.releasedIssues.map((released) => released.issueId)).toContain(w.issueId);
    expect((await readIssue(w.issueId)).status).toBe("todo");

    // Pass 2 (after the sweep) starts the same retry once more.
    await reconcileWorkflow(db, { timeoutMinutes: 60 });
    step = await readStep(w.stepRunId);
    expect(step.status).toBe("pending");
    expect(retryOf(step)?.state).toBe("dispatching");
    const wakes = await wakesWithKey(w.stepRunId, 1);
    expect(wakes).toHaveLength(2);
    expect(wakes.filter((row) => row.status === "queued")).toHaveLength(1);
    expect(await runsForIssue(w.issueId)).toHaveLength(2);
    expect(await revertEvents(w.stepRunId)).toHaveLength(1);
  });

  it("b: a second loss of the same retry comes back again and both revert events exist", async () => {
    const w = await seedPromotedRetry();
    const dispatchingAt1 = await loseAttempt({ stepRunId: w.stepRunId, heartbeatRunId: w.promotedRunId, wakeId: w.wakeId });
    await sweepOrphanedLocks(db, { now: new Date(), graceMs: SWEEP_GRACE_MS });
    await reconcileWorkflow(db, { timeoutMinutes: 60 });
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(2);

    // The recovered attempt is lost a second time (the step is pending this time).
    const recoveredStep = await readStep(w.stepRunId);
    expect(retryOf(recoveredStep)?.state).toBe("dispatching");
    const runs = await runsForIssue(w.issueId);
    const recoveredRun = runs.find((row) => row.id !== w.promotedRunId)!;
    const recoveredWake = (await wakesWithKey(w.stepRunId, 1)).find((row) => row.runId === recoveredRun.id)!;
    const dispatchingAt2 = await loseAttempt({ stepRunId: w.stepRunId, heartbeatRunId: recoveredRun.id, wakeId: recoveredWake.id });

    await sweepOrphanedLocks(db, { now: new Date(), graceMs: SWEEP_GRACE_MS });
    await reconcileWorkflow(db, { timeoutMinutes: 60 });

    const step = await readStep(w.stepRunId);
    expect(step.status).toBe("pending");
    expect(retryOf(step)?.state).toBe("dispatching");
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(3);
    expect(await runsForIssue(w.issueId)).toHaveLength(3);
    const events = await revertEvents(w.stepRunId);
    expect(events.map((row) => row.idempotencyKey)).toEqual([
      `workflow-retry-dispatching-orphan:${w.stepRunId}:1:3:${dispatchingAt1}`,
      `workflow-retry-dispatching-orphan:${w.stepRunId}:1:3:${dispatchingAt2}`,
    ]);
  });

  it("c: two reconcilers at the same moment revert the loss exactly once", async () => {
    const w = await seedPromotedRetry();
    await loseAttempt({ stepRunId: w.stepRunId, heartbeatRunId: w.promotedRunId, wakeId: w.wakeId });

    await Promise.all([
      reconcileDueWorkflowStepRetries(db, new Date()),
      reconcileDueWorkflowStepRetries(db, new Date()),
    ]);

    expect(await revertEvents(w.stepRunId)).toHaveLength(1);
    const step = await readStep(w.stepRunId);
    expect(step.status).toBe("pending");
    expect(retryOf(step)?.state).toBe("waiting");
    // The issue is still in_progress, so no wake may be created by either reconciler.
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(1);
    expect(await runsForIssue(w.issueId)).toHaveLength(1);
  });

  it("c: a live in-flight run or a live wake on the lost step prevents the revert", async () => {
    const withLiveRun = await seedPromotedRetry();
    await loseAttempt({ stepRunId: withLiveRun.stepRunId, heartbeatRunId: withLiveRun.promotedRunId, wakeId: withLiveRun.wakeId });
    await db.insert(heartbeatRuns).values({
      companyId, agentId: withLiveRun.agentId, issueId: withLiveRun.issueId,
      status: "running", invocationSource: "test", startedAt: new Date(),
    });

    const withLiveWake = await seedPromotedRetry();
    await loseAttempt({ stepRunId: withLiveWake.stepRunId, heartbeatRunId: withLiveWake.promotedRunId, wakeId: withLiveWake.wakeId });
    await db.insert(agentWakeupRequests).values({
      companyId, agentId: withLiveWake.agentId, source: "test", status: "queued",
      issueId: withLiveWake.issueId, workflowRunId: withLiveWake.runId,
      workflowStepRunId: withLiveWake.stepRunId, workflowExecutionGeneration: 3,
      requestKind: "workflow_resume",
    });

    await reconcileDueWorkflowStepRetries(db, new Date());

    for (const w of [withLiveRun, withLiveWake]) {
      const step = await readStep(w.stepRunId);
      expect(step.status).toBe("running");
      expect(retryOf(step)?.state).toBe("dispatching");
      expect((step.metadata as Record<string, unknown>).workflowRetryDispatchingAt).toBeTruthy();
      expect(await revertEvents(w.stepRunId)).toHaveLength(0);
      expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(1);
    }
  });

  it("c: before the orphan grace time nothing happens", async () => {
    const w = await seedPromotedRetry();
    await loseAttempt({ stepRunId: w.stepRunId, heartbeatRunId: w.promotedRunId, wakeId: w.wakeId }, { backdateMs: 30_000 });

    await reconcileDueWorkflowStepRetries(db, new Date());

    const step = await readStep(w.stepRunId);
    expect(step.status).toBe("running");
    expect(retryOf(step)?.state).toBe("dispatching");
    expect(await revertEvents(w.stepRunId)).toHaveLength(0);
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(1);
  });

  it("d: the promoted retry fails with one retry left and then succeeds with the same outcome as on main", async () => {
    const w = await seedPromotedRetry();

    // Settled failure of retry 1: the run ends, its wake completes and the issue goes
    // blocked through the real issue service, which syncs the workflow run.
    const failedAt = new Date();
    await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: failedAt, updatedAt: failedAt })
      .where(eq(agentWakeupRequests.id, w.wakeId));
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: failedAt, error: "retry 1 failed" })
      .where(eq(heartbeatRuns.id, w.promotedRunId));
    await issueService(db).update(w.issueId, { status: "blocked" });

    const afterFail = await readStep(w.stepRunId);
    expect(afterFail.status).toBe("pending");
    expect(afterFail.retryCount).toBe(2);
    expect(retryOf(afterFail)).toMatchObject({ state: "waiting", retryNumber: 2, maxRetries: 2 });
    expect((await wakesWithKey(w.stepRunId, 2))).toHaveLength(0);

    // Retry 2 becomes due and dispatches through the retry job.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await reconcileDueWorkflowStepRetries(db);
    const afterDispatch = await readStep(w.stepRunId);
    expect(retryOf(afterDispatch)).toMatchObject({ state: "dispatching", retryNumber: 2 });
    const retry2Wakes = await wakesWithKey(w.stepRunId, 2);
    expect(retry2Wakes).toHaveLength(1);
    const retry2RunId = retry2Wakes[0]!.runId!;
    expect(retry2RunId).toBeTruthy();
    expect((await readStep(w.stepRunId)).status).toBe("pending");

    // Retry 2 succeeds: its run ends and the issue completes through the real issue service.
    const doneAt = new Date();
    await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: doneAt, updatedAt: doneAt })
      .where(eq(agentWakeupRequests.id, retry2Wakes[0]!.id));
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: doneAt })
      .where(eq(heartbeatRuns.id, retry2RunId));
    await issueService(db).update(w.issueId, { status: "done" });

    const final = await readStep(w.stepRunId);
    expect(final.status).toBe("completed");
    expect(final.completedAt).not.toBeNull();
    expect((final.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
    expect((final.metadata as Record<string, unknown>).workflowRetryExhaustion).toBeUndefined();
  });

  it("finalization v1: an unsettled terminal run still counts as live, so the revert waits for the settlement", async () => {
    const w = await seedPromotedRetry();
    await loseAttempt({ stepRunId: w.stepRunId, heartbeatRunId: w.promotedRunId, wakeId: w.wakeId }, { finalizationVersion: 1, settledAt: null });
    await db.update(instanceSettings)
      .set({ experimental: { enableHeartbeatFinalizationV1: true } })
      .where(eq(instanceSettings.singletonKey, "default"));
    try {
      // The v1-unsettled failed run is still in-flight: nothing may be reverted yet.
      await reconcileDueWorkflowStepRetries(db, new Date());
      let step = await readStep(w.stepRunId);
      expect(step.status).toBe("running");
      expect(retryOf(step)?.state).toBe("dispatching");
      expect(await revertEvents(w.stepRunId)).toHaveLength(0);

      // Once the run is settled the same loss reverts as usual.
      await db.update(heartbeatRuns).set({ settledAt: new Date() }).where(eq(heartbeatRuns.id, w.promotedRunId));
      await reconcileDueWorkflowStepRetries(db, new Date());
      step = await readStep(w.stepRunId);
      expect(step.status).toBe("pending");
      expect(retryOf(step)?.state).toBe("waiting");
      expect(await revertEvents(w.stepRunId)).toHaveLength(1);
    } finally {
      await db.update(instanceSettings)
        .set({ experimental: { enableHeartbeatFinalizationV1: false } })
        .where(eq(instanceSettings.singletonKey, "default"));
    }
  });

  // ── S1-18 + S1-25 round 3: a lost retry comes back at most three times ──
  // [seed contract] identical to the promoted world above (real dispatch, real queue
  //   promotion, real periodic jobs); only the loss count differs.

  async function lostAttemptEvents(stepRunId: string) {
    return db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.workflowStepRunId, stepRunId),
      eq(workflowTransitionEvents.eventType, "workflow_retry_lost_attempt_failed"),
    ));
  }

  /** Loses the newest live attempt of one retry number and sweeps its issue free. */
  async function loseLatestAttempt(w: Awaited<ReturnType<typeof seedPromotedRetry>>, retryNumber: number) {
    const runs = await runsForIssue(w.issueId);
    const run = runs.find((row) => row.status === "queued" || row.status === "running") ?? runs.at(-1)!;
    const wakes = await wakesWithKey(w.stepRunId, retryNumber);
    const wake = wakes.find((row) => row.runId === run.id)
      ?? wakes.filter((row) => !["failed", "completed"].includes(row.status)).at(-1)
      ?? wakes.at(-1)!;
    const dispatchingAt = await loseAttempt({ stepRunId: w.stepRunId, heartbeatRunId: run.id, wakeId: wake.id });
    await sweepOrphanedLocks(db, { now: new Date(), graceMs: SWEEP_GRACE_MS });
    return dispatchingAt;
  }

  it("A: three losses return, the fourth ends the attempt as one counted failure, and the new number counts from zero up to exhaustion", async () => {
    const w = await seedPromotedRetry();

    // Three losses of retry number 1: each returns to waiting (a revert event) and
    // the same number is started once more by the ordinary dispatch path.
    for (let loss = 0; loss < 3; loss++) {
      await loseLatestAttempt(w, 1);
      await reconcileWorkflow(db, { timeoutMinutes: 60 });
    }
    expect(await revertEvents(w.stepRunId)).toHaveLength(3);
    expect((await readStep(w.stepRunId)).retryCount).toBe(1);
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(4);

    // The fourth loss: the limit of three returns is reached, so END turns the
    // attempt into one counted failure and the retry pass schedules number 2.
    await loseLatestAttempt(w, 1);
    await reconcileWorkflow(db, { timeoutMinutes: 60 });
    const ended = await readStep(w.stepRunId);
    expect(ended.status).toBe("pending");
    expect(ended.retryCount).toBe(2);
    expect(retryOf(ended)).toMatchObject({ retryNumber: 2, maxRetries: 2 });
    expect(await lostAttemptEvents(w.stepRunId)).toHaveLength(1);
    expect((await readIssue(w.issueId)).status).toBe("blocked");
    // The next number's delay (1s) makes it due on the following pass.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await reconcileWorkflow(db, { timeoutMinutes: 60 });
    expect(await wakesWithKey(w.stepRunId, 2)).toHaveLength(1);
    expect(retryOf(await readStep(w.stepRunId))?.state).toBe("dispatching");

    // The new number counts from zero: three more returns of number 2.
    for (let loss = 0; loss < 3; loss++) {
      await loseLatestAttempt(w, 2);
      await reconcileWorkflow(db, { timeoutMinutes: 60 });
    }
    const numberTwoReturns = (await revertEvents(w.stepRunId))
      .filter((event) => (event.payload as Record<string, unknown>).retryNumber === 2);
    expect(numberTwoReturns).toHaveLength(3);
    expect(await wakesWithKey(w.stepRunId, 2)).toHaveLength(4);

    // The fourth loss of number 2: no number is left, the step ends failed with the
    // exhaustion record. The bound holds: four starts per number, two counted ends.
    await loseLatestAttempt(w, 2);
    await reconcileWorkflow(db, { timeoutMinutes: 60 });
    const final = await readStep(w.stepRunId);
    expect(final.status).toBe("failed");
    expect(final.retryCount).toBe(2);
    expect((final.metadata as Record<string, unknown>).workflowRetryExhaustion)
      .toEqual({ attempts: 3, maxRetries: 2 });
    expect(await lostAttemptEvents(w.stepRunId)).toHaveLength(2);
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(4);
    expect(await wakesWithKey(w.stepRunId, 2)).toHaveLength(4);
    expect(await wakesWithKey(w.stepRunId, 3)).toHaveLength(0);
  });

  it("A: with no retry left the fourth loss ends the attempt with the exhaustion record", async () => {
    const w = await seedPromotedRetry({ maxRetries: 1 });

    for (let loss = 0; loss < 3; loss++) {
      await loseLatestAttempt(w, 1);
      await reconcileWorkflow(db, { timeoutMinutes: 60 });
    }
    expect(await revertEvents(w.stepRunId)).toHaveLength(3);
    expect(await wakesWithKey(w.stepRunId, 1)).toHaveLength(4);

    await loseLatestAttempt(w, 1);
    await reconcileWorkflow(db, { timeoutMinutes: 60 });

    const final = await readStep(w.stepRunId);
    expect(final.status).toBe("failed");
    expect(final.retryCount).toBe(1);
    expect((final.metadata as Record<string, unknown>).workflowRetryExhaustion)
      .toEqual({ attempts: 2, maxRetries: 1 });
    expect(await lostAttemptEvents(w.stepRunId)).toHaveLength(1);
    expect(await wakesWithKey(w.stepRunId, 2)).toHaveLength(0);
  });
});
