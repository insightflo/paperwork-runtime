import { randomUUID } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { reconcileDueWorkflowStepRetries } from "../services/workflow/retry-reconciler.js";
import { reconcileDeadlockedWorkflowRuns } from "../services/workflow/deadlock-reconciler.js";
import { scheduleWorkflowStepRetry } from "../services/workflow/step-retry-scheduler.js";
import { reopenCheckpointRow } from "../services/workflow/checkpoint-stale-consumer.js";
import { readWorkflowRetryMetadata, type WorkflowRetryMetadata } from "../services/workflow/retry-policy.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip cancelled-issue retry tests: ${support.reason ?? "unsupported"}`);

const END_EVENT = "workflow_retry_issue_cancelled";
const END_SUMMARY = "retry_issue_cancelled";
const ENDED_REASON = "due workflow retry ended after its issue was cancelled";
const past = () => new Date(Date.now() - 60_000);

/** Heartbeat runs seeded to fill the agents' only slot; the guard ignores exactly these. */
const seededSlotRunIds = new Set<string>();

/** A valid `waiting` retry mark as the scheduler writes it. */
function waitingMark(retryNumber: number, nextEligibleAt: string) {
  return {
    state: "waiting" as const, retryNumber, maxRetries: 2, nextEligibleAt,
    sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: "boom",
  };
}

describeEP("workflow step retry with a cancelled issue (S1-35)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("retry-cancelled-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    // [S1-35 rework 2] Guard: no test of this file may execute a run. Every seeded
    // agent's only heartbeat slot is filled by a seeded running run, so a released
    // wake must stay queued. Any other run with a startedAt means a wake was really
    // promoted and executed.
    const startedRuns = await db.select({
      id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status,
    }).from(heartbeatRuns).where(isNotNull(heartbeatRuns.startedAt));
    const unseededStarted = startedRuns.filter((run) => !seededSlotRunIds.has(run.id));
    expect(unseededStarted, "a released wake started a heartbeat run instead of staying queued")
      .toEqual([]);
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedCompanyAgent(status: "active" | "paused" = "active") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: `CancelCo-${companyId.slice(0, 8)}`, status: "active",
      // Eight random hex characters: five collided across suites (S1-36 pattern).
      issuePrefix: `CX${companyId.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Worker", role: "worker", status,
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    // Fill the agent's only heartbeat slot (maxConcurrentRuns defaults to 1) with a
    // running run that has no issue and no step. A released retry wake then stays
    // queued — the product's normal busy-agent behaviour — so no test executes a run,
    // touches the workspace/skill preparation, or invokes the codex_local adapter.
    // The run is unlinked, so the live-signal checks that scope heartbeats by issue or
    // step (retry-execution-state.ts, retry-reconciler.ts) never see it, and no mission
    // runtime exists here to engage mission dedup.
    const slotRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: slotRunId, companyId, agentId, status: "running",
      invocationSource: "test", startedAt: past(),
    });
    seededSlotRunIds.add(slotRunId);
    return { companyId, agentId };
  }

  async function seedRun(input: {
    companyId: string; startedAt?: Date;
    steps: Array<{ id: string; agentId: string; dependencies?: string[] }>;
  }) {
    const workflowId = randomUUID();
    const runId = randomUUID();
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId: input.companyId, name: `WF-${runId.slice(0, 6)}`,
      stepsJson: input.steps.map((step) => ({
        id: step.id, name: step.id, type: "agent", agentId: step.agentId,
        dependencies: step.dependencies ?? [],
        onFailure: "retry", maxRetries: 2,
      })),
    });
    await db.insert(workflowRuns).values({
      id: runId, companyId: input.companyId, workflowId, status: "running", triggeredBy: "test",
      startedAt: input.startedAt ?? past(),
    });
    return { workflowId, runId };
  }

  async function seedIssue(input: { companyId: string; agentId?: string; status: string }) {
    const [issue] = await db.insert(issues).values({
      companyId: input.companyId, title: "retry issue", status: input.status,
      assigneeAgentId: input.agentId ?? null,
      ...(input.status === "cancelled" ? { cancelledAt: past() } : {}),
    }).returning({ id: issues.id });
    return issue.id;
  }

  async function seedStepRun(input: {
    runId: string; stepId: string; issueId?: string | null; status: string;
    retryCount?: number; metadata?: Record<string, unknown>;
    startedAt?: Date | null; completedAt?: Date | null;
  }) {
    const stepRunId = randomUUID();
    await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId: input.runId, stepId: input.stepId,
      issueId: input.issueId ?? null, status: input.status,
      retryCount: input.retryCount ?? 0, executionGeneration: 1,
      metadata: input.metadata ?? {},
      ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
      ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
    });
    return stepRunId;
  }

  async function readStep(stepRunId: string) {
    const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    if (!row) throw new Error(`step run ${stepRunId} missing`);
    return row;
  }

  async function readRun(runId: string) {
    const [row] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
    if (!row) throw new Error(`run ${runId} missing`);
    return row;
  }

  async function eventsOfType(runId: string, eventType: string) {
    return db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowRunId, runId),
      eq(workflowTransitionEvents.eventType, eventType),
    ));
  }

  async function scheduledRetryEvents(runId: string) {
    return eventsOfType(runId, "workflow_step_retry_scheduled");
  }

  async function activityRows(stepRunId: string, action: string) {
    return db.select().from(activityLog).where(and(
      eq(activityLog.entityType, "workflow_step_run"),
      eq(activityLog.entityId, stepRunId),
      eq(activityLog.action, action),
    ));
  }

  /**
   * Seeds a failed step run and schedules its retry the way decision gate A does
   * (scheduleWorkflowStepRetry on the failed row), so the durable state after this
   * helper is a pending step holding a `waiting` mark with retryCount incremented.
   * The failed row and the scheduling snapshot share one completedAt so the CAS
   * observes exactly the seeded row.
   */
  async function seedFailedStepScheduledForRetry(input: {
    companyId: string; runId: string; stepId: string; issueId: string | null;
  }): Promise<{ stepRunId: string; mark: WorkflowRetryMetadata; nextEligibleAt: string }> {
    const failedAt = past();
    const stepRunId = await seedStepRun({
      runId: input.runId, stepId: input.stepId, issueId: input.issueId,
      status: "failed", retryCount: 0, startedAt: past(), completedAt: failedAt,
      metadata: {},
    });
    const result = await scheduleWorkflowStepRetry(db, {
      companyId: input.companyId,
      workflowRunId: input.runId,
      stepRunId,
      retryNumber: 1,
      maxRetries: 2,
      delaySeconds: 0,
      observedStatus: "failed",
      observedRetryCount: 0,
      observedCompletedAt: failedAt,
      observedLastDispatchRequestId: null,
      observedMetadataSnapshot: {},
      errorSummary: "attempt failed",
      observedExecutionGeneration: 1,
    });
    expect(result.result).toBe("scheduled");
    const step = await readStep(stepRunId);
    expect(step.status).toBe("pending");
    expect(step.retryCount).toBe(1);
    const mark = readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry);
    if (!mark) throw new Error("expected a waiting retry mark after scheduling");
    return { stepRunId, mark, nextEligibleAt: result.result === "scheduled" ? result.nextEligibleAt : "" };
  }

  async function cancelIssue(issueId: string) {
    await db.update(issues).set({ status: "cancelled", cancelledAt: past() }).where(eq(issues.id, issueId));
  }

  it("a running step whose issue is cancelled fails without a retry mark and the run converges", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
    const issueId = await seedIssue({ companyId, agentId, status: "cancelled" });
    const stepRunId = await seedStepRun({ runId, stepId: "s1", issueId, status: "running", startedAt: past() });

    await syncWorkflowRunState(db, runId);

    const step = await readStep(stepRunId);
    expect(step.status).toBe("failed");
    expect(step.retryCount).toBe(0);
    expect((step.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
    expect((step.metadata as Record<string, unknown>).workflowRetryExhaustion).toBeUndefined();
    expect(await scheduledRetryEvents(runId)).toHaveLength(0);
    expect((await readRun(runId)).status).toBe("failed");
  });

  it("a failed step that still holds a retry mark loses it without a new number", async () => {
    // The mark is the endLostRetryAttempt precedent: a failed row may still carry a
    // waiting mark for the ordinary retry pass to count. A cancelled issue must never
    // be counted into a new number.
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
    const issueId = await seedIssue({ companyId, agentId, status: "cancelled" });
    const stepRunId = await seedStepRun({
      runId, stepId: "s1", issueId, status: "failed", retryCount: 1,
      startedAt: past(), completedAt: past(),
      metadata: { workflowRetry: waitingMark(1, new Date(Date.now() + 3_600_000).toISOString()) },
    });

    await syncWorkflowRunState(db, runId);

    const step = await readStep(stepRunId);
    expect(step.status).toBe("failed");
    expect(step.retryCount).toBe(1);
    const metadata = step.metadata as Record<string, unknown>;
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryExhaustion).toBeUndefined();
    // The removal is a terminal attempt, not a silent loss of history.
    expect(Array.isArray(metadata.workflowRetryAttempts)).toBe(true);
    expect(metadata.workflowRetryAttempts).toHaveLength(1);
    expect(await scheduledRetryEvents(runId)).toHaveLength(0);
    expect((await readRun(runId)).status).toBe("failed");
  });

  it("a following unstarted step does not wedge the run", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({
      companyId,
      steps: [{ id: "s1", agentId }, { id: "s2", agentId, dependencies: ["s1"] }],
    });
    const issueId = await seedIssue({ companyId, agentId, status: "cancelled" });
    await seedStepRun({ runId, stepId: "s1", issueId, status: "running", startedAt: past() });

    await syncWorkflowRunState(db, runId);
    const steps = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));
    const first = steps.find((step) => step.stepId === "s1");
    const second = steps.find((step) => step.stepId === "s2");
    expect(first?.status).toBe("failed");
    expect(first?.metadata as Record<string, unknown>).not.toHaveProperty("workflowRetry");
    expect(second?.status).toBe("pending");
    expect(second?.issueId).toBeNull();
    expect((await readRun(runId)).status).toBe("running");

    const results = await reconcileDeadlockedWorkflowRuns(db, 0);
    expect(results).toEqual([expect.objectContaining({ runId, action: "recovered" })]);
    expect((await readRun(runId)).status).toBe("failed");
    const stepsAfter = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));
    expect(stepsAfter.find((step) => step.stepId === "s2")?.status).toBe("skipped");
    expect(await scheduledRetryEvents(runId)).toHaveLength(0);
  });

  it("the first due pass ends the wait with one event and keeps retryCount", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    const { stepRunId, nextEligibleAt } = await seedFailedStepScheduledForRetry({
      companyId, runId, stepId: "s1", issueId,
    });
    // The issue is cancelled after the scheduling.
    await cancelIssue(issueId);

    const results = await reconcileDueWorkflowStepRetries(db, new Date());
    expect(results).toContainEqual(expect.objectContaining({ runId, action: "recovered", reason: ENDED_REASON }));

    const step = await readStep(stepRunId);
    expect(step.status).toBe("failed");
    expect(step.retryCount).toBe(1);
    const metadata = step.metadata as Record<string, unknown>;
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryExhaustion).toBeUndefined();
    expect(step.lastDispatchErrorSummary).toBe(END_SUMMARY);
    expect(step.lastDispatchErrorAt).not.toBeNull();
    expect(step.completedAt).not.toBeNull();

    const events = await eventsOfType(runId, END_EVENT);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      workflowStepRunId: stepRunId, issueId,
      executionGeneration: 1,
      idempotencyKey: `workflow-retry-issue-cancelled:${stepRunId}:1:1:${nextEligibleAt}`,
      fromStatus: "pending", toStatus: "failed", decision: "fail", reason: END_SUMMARY,
    });
    expect(await activityRows(stepRunId, "workflow.retry_issue_cancelled")).toHaveLength(1);
    expect(await scheduledRetryEvents(runId)).toHaveLength(1);
    // The single failed step converges through the ordinary finalizer of the same pass.
    expect((await readRun(runId)).status).toBe("failed");
  });

  it("a second pass, concurrent passes, and three more syncs add nothing", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({
      companyId,
      steps: [{ id: "s1", agentId }, { id: "s2", agentId }],
    });
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    const { stepRunId } = await seedFailedStepScheduledForRetry({
      companyId, runId, stepId: "s1", issueId,
    });
    const s2IssueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    await seedStepRun({ runId, stepId: "s2", issueId: s2IssueId, status: "running", startedAt: past() });
    await cancelIssue(issueId);

    const results = await reconcileDueWorkflowStepRetries(db, new Date());
    expect(results).toContainEqual(expect.objectContaining({ runId, action: "recovered", reason: ENDED_REASON }));
    const step = await readStep(stepRunId);
    expect(step.status).toBe("failed");
    expect(step.retryCount).toBe(1);
    // The run stays running because the sibling step is live.
    expect((await readRun(runId)).status).toBe("running");

    // Three more syncs: the retry pass runs each time and must refuse a cancelled issue.
    for (let i = 0; i < 3; i += 1) {
      await syncWorkflowRunState(db, runId);
      const afterSync = await readStep(stepRunId);
      expect(afterSync.status).toBe("failed");
      expect(afterSync.retryCount).toBe(1);
      expect((afterSync.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
    }
    expect(await scheduledRetryEvents(runId)).toHaveLength(1);
    expect(await eventsOfType(runId, END_EVENT)).toHaveLength(1);

    // A second pass after the end adds nothing.
    await reconcileDueWorkflowStepRetries(db, new Date());
    expect(await scheduledRetryEvents(runId)).toHaveLength(1);
    expect(await eventsOfType(runId, END_EVENT)).toHaveLength(1);
    expect((await readStep(stepRunId)).retryCount).toBe(1);
  });

  it("two due passes at once end the wait once", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    const { stepRunId } = await seedFailedStepScheduledForRetry({
      companyId, runId, stepId: "s1", issueId,
    });
    await cancelIssue(issueId);

    await Promise.all([
      reconcileDueWorkflowStepRetries(db, new Date()),
      reconcileDueWorkflowStepRetries(db, new Date()),
    ]);

    const step = await readStep(stepRunId);
    expect(step.status).toBe("failed");
    expect(step.retryCount).toBe(1);
    expect((step.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
    expect(step.lastDispatchErrorSummary).toBe(END_SUMMARY);
    expect(await eventsOfType(runId, END_EVENT)).toHaveLength(1);
    expect(await scheduledRetryEvents(runId)).toHaveLength(1);
    expect(await activityRows(stepRunId, "workflow.retry_issue_cancelled")).toHaveLength(1);
  });

  /**
   * Revives a skipped step that has an issue the way invalidateStaleCheckpointConsumers
   * does for a skipped downstream row: reopenCheckpointRow with incrementRetry false.
   * The row keeps retryCount N while the waiting mark gets retryNumber N+1 — the
   * S1-35 rework wedge shape. Returns the reopen time (the mark's nextEligibleAt).
   */
  async function reopenSkippedStepWithIssue(stepRunId: string): Promise<Date> {
    const row = await readStep(stepRunId);
    const reopenNow = new Date(Date.now() - 30_000);
    let reopened = false;
    await db.transaction(async (tx) => {
      reopened = await reopenCheckpointRow(tx, {
        row,
        action: "auto_sync_stale",
        reason: "stale_upstream_downstream_skip_clear",
        incrementRetry: false,
        bumpGeneration: true,
        now: reopenNow,
      });
    });
    if (!reopened) throw new Error("expected the checkpoint reopen to succeed");
    return reopenNow;
  }

  it("a checkpoint-reopened step whose issue is cancelled ends its wait on the first due pass", async () => {
    // [S1-35 rework] reopenCheckpointRow with incrementRetry false keeps retryCount
    // at N while the waiting mark gets N+1. The due loop's classifier answered
    // "failed" for retryCount !== retryNumber before it ever looked at the mark, so
    // the wait could never end and the run stayed running. The first due pass must
    // end it, one event, retryCount stays N, no further number, run terminal.
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
    const issueId = await seedIssue({ companyId, agentId, status: "cancelled" });
    const stepRunId = await seedStepRun({
      runId, stepId: "s1", issueId, status: "skipped", retryCount: 1,
      completedAt: past(), metadata: { failureCascadeSkipped: true },
    });
    const reopenNow = await reopenSkippedStepWithIssue(stepRunId);

    // The wedge shape is really on the row: pending, retryCount 1, waiting mark 2.
    const reopenedStep = await readStep(stepRunId);
    expect(reopenedStep.status).toBe("pending");
    expect(reopenedStep.retryCount).toBe(1);
    expect(readWorkflowRetryMetadata((reopenedStep.metadata as Record<string, unknown>).workflowRetry))
      .toMatchObject({ state: "waiting", retryNumber: 2 });
    expect(reopenedStep.executionGeneration).toBe(2);

    const results = await reconcileDueWorkflowStepRetries(db, new Date());
    expect(results).toContainEqual(expect.objectContaining({ runId, action: "recovered", reason: ENDED_REASON }));

    const step = await readStep(stepRunId);
    expect(step.status).toBe("failed");
    expect(step.retryCount).toBe(1);
    const metadata = step.metadata as Record<string, unknown>;
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryExhaustion).toBeUndefined();
    expect(step.lastDispatchErrorSummary).toBe(END_SUMMARY);
    expect(step.lastDispatchErrorAt).not.toBeNull();
    expect(step.completedAt).not.toBeNull();

    const events = await eventsOfType(runId, END_EVENT);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      workflowStepRunId: stepRunId, issueId,
      executionGeneration: 2,
      idempotencyKey: `workflow-retry-issue-cancelled:${stepRunId}:2:2:${reopenNow.toISOString()}`,
      fromStatus: "pending", toStatus: "failed", decision: "fail", reason: END_SUMMARY,
    });
    expect(await activityRows(stepRunId, "workflow.retry_issue_cancelled")).toHaveLength(1);
    // The reopen minted no number, and none is scheduled after the end.
    expect(await scheduledRetryEvents(runId)).toHaveLength(0);
    expect((await readRun(runId)).status).toBe("failed");

    // More syncs add nothing: the retry pass refuses the cancelled issue (rule 1).
    for (let i = 0; i < 3; i += 1) {
      await syncWorkflowRunState(db, runId);
      const after = await readStep(stepRunId);
      expect(after.status).toBe("failed");
      expect(after.retryCount).toBe(1);
      const metaAfter = after.metadata as Record<string, unknown>;
      expect(metaAfter.workflowRetry).toBeUndefined();
      expect(metaAfter.workflowRetryExhaustion).toBeUndefined();
    }
    expect(await eventsOfType(runId, END_EVENT)).toHaveLength(1);
    expect(await scheduledRetryEvents(runId)).toHaveLength(0);
  });

  it("a checkpoint-reopened step whose issue is todo keeps today's path", async () => {
    // "As today" measured at the base commit: a todo wait is never ended. The launch
    // loop wakes the todo issue through the ordinary wake path. [S1-35 rework 2] With
    // the agent's only heartbeat slot filled by the seeded run the wake is admitted and
    // stays queued, so the ordinary release marks the retry dispatching (the mark's
    // dispatching CAS needs an accepted wake, retry-launch-dispatch.ts) — at the base
    // the wake was refused prestart (identity wedge, retry key N+1 vs retryCount N,
    // producer-attempt.ts) before that CAS, which left the mark waiting. What must not
    // change either way: no END event, the step stays pending, the run stays running.
    // This pin keeps rule 2 the only changed path: a todo wait must never be ended,
    // only a cancelled one may.
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
    const issueId = await seedIssue({ companyId, agentId, status: "todo" });
    const stepRunId = await seedStepRun({
      runId, stepId: "s1", issueId, status: "skipped", retryCount: 1,
      completedAt: past(), metadata: { failureCascadeSkipped: true },
    });
    await reopenSkippedStepWithIssue(stepRunId);

    const results = await reconcileDueWorkflowStepRetries(db, new Date());
    expect(results).not.toContainEqual(expect.objectContaining({ runId, reason: ENDED_REASON }));

    const step = await readStep(stepRunId);
    expect(step.status).toBe("pending");
    expect(step.retryCount).toBe(1);
    const mark = readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry);
    expect(mark?.state).toBe("dispatching");
    expect(mark?.retryNumber).toBe(2);
    expect(step.lastDispatchErrorSummary).not.toBe(END_SUMMARY);
    // The sync enqueued the wake through the ordinary wake path; the seeded slot run
    // keeps the agent's only slot filled, so the wake stays queued and nothing starts.
    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.issueId, issueId),
      eq(agentWakeupRequests.idempotencyKey, `workflow-step-retry:${stepRunId}:2`),
    ));
    expect(wakes.length).toBeGreaterThan(0);
    expect(wakes.every((wake) => wake.status === "queued")).toBe(true);
    expect(await eventsOfType(runId, END_EVENT)).toHaveLength(0);
    expect((await readRun(runId)).status).toBe("running");
  });

  it("a checkpoint-reopened step whose issue is in review keeps its mark", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
    const issueId = await seedIssue({ companyId, agentId, status: "in_review" });
    const stepRunId = await seedStepRun({
      runId, stepId: "s1", issueId, status: "skipped", retryCount: 1,
      completedAt: past(), metadata: { failureCascadeSkipped: true },
    });
    await reopenSkippedStepWithIssue(stepRunId);

    await reconcileDueWorkflowStepRetries(db, new Date());

    const step = await readStep(stepRunId);
    expect(step.status).toBe("pending");
    expect(step.retryCount).toBe(1);
    const mark = readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry);
    expect(mark?.state).toBe("waiting");
    expect(mark?.retryNumber).toBe(2);
    expect(step.lastDispatchErrorSummary).not.toBe(END_SUMMARY);
    expect(await eventsOfType(runId, END_EVENT)).toHaveLength(0);
    expect((await readRun(runId)).status).toBe("running");
  });

  it("an issue reopened to todo before the end starts the retry", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    const { stepRunId } = await seedFailedStepScheduledForRetry({
      companyId, runId, stepId: "s1", issueId,
    });
    await cancelIssue(issueId);
    // The person reopens before the reconciler locks anything.
    await db.update(issues).set({ status: "todo", cancelledAt: null }).where(eq(issues.id, issueId));

    const results = await reconcileDueWorkflowStepRetries(db, new Date());
    expect(results).not.toContainEqual(expect.objectContaining({ runId, reason: ENDED_REASON }));
    expect(await eventsOfType(runId, END_EVENT)).toHaveLength(0);

    const step = await readStep(stepRunId);
    expect(step.status).toBe("pending");
    expect(step.retryCount).toBe(1);
    const mark = readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry);
    expect(mark?.state).toBe("dispatching");
    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.issueId, issueId),
      eq(agentWakeupRequests.idempotencyKey, `workflow-step-retry:${stepRunId}:1`),
    ));
    expect(wakes).toHaveLength(1);
    expect((await readRun(runId)).status).toBe("running");
  });

  it("after the end a reopened issue restarts the step while the run is running", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const { runId } = await seedRun({
      companyId,
      steps: [{ id: "s1", agentId }, { id: "s2", agentId }],
    });
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    const { stepRunId } = await seedFailedStepScheduledForRetry({
      companyId, runId, stepId: "s1", issueId,
    });
    const s2IssueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    await seedStepRun({ runId, stepId: "s2", issueId: s2IssueId, status: "running", startedAt: past() });
    await cancelIssue(issueId);

    await reconcileDueWorkflowStepRetries(db, new Date());
    expect((await readStep(stepRunId)).status).toBe("failed");
    expect((await readRun(runId)).status).toBe("running");

    // Reopen after the end: the ordinary path restarts the step (a new execution is
    // possible again) and no second END is written.
    await db.update(issues).set({ status: "todo", cancelledAt: null }).where(eq(issues.id, issueId));
    await syncWorkflowRunState(db, runId);

    const step = await readStep(stepRunId);
    expect(step.status).not.toBe("failed");
    expect(await eventsOfType(runId, END_EVENT)).toHaveLength(1);
    expect((await readRun(runId)).status).toBe("running");
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.issueId, issueId));
    expect(wakes.length).toBeGreaterThan(0);
  });

  it("unchanged issue states and refusal shapes are not ended", async () => {
    // Each scenario seeds a scheduled (due) waiting retry of one number and a single
    // due pass, then asserts today's behaviour: only a cancelled issue may end the wait.
    const cases: Array<{
      name: string;
      agentStatus?: "active" | "paused";
      issueStatus: string;
      expectedMark: "waiting" | "dispatching";
      expectedStepStatus: string;
    }> = [
      { name: "todo releases the retry", issueStatus: "todo", expectedMark: "dispatching", expectedStepStatus: "pending" },
      { name: "blocked releases the retry", issueStatus: "blocked", expectedMark: "dispatching", expectedStepStatus: "pending" },
      { name: "done releases the retry", issueStatus: "done", expectedMark: "dispatching", expectedStepStatus: "pending" },
      { name: "in_review keeps waiting", issueStatus: "in_review", expectedMark: "waiting", expectedStepStatus: "pending" },
      { name: "backlog keeps waiting", issueStatus: "backlog", expectedMark: "waiting", expectedStepStatus: "pending" },
      { name: "a paused agent does not end the wait", agentStatus: "paused", issueStatus: "todo", expectedMark: "dispatching", expectedStepStatus: "pending" },
    ];
    for (const testCase of cases) {
      const { companyId, agentId } = await seedCompanyAgent(testCase.agentStatus);
      const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
      const issueId = await seedIssue({ companyId, agentId, status: testCase.issueStatus });
      const { stepRunId } = await seedFailedStepScheduledForRetry({
        companyId, runId, stepId: "s1", issueId,
      });

      await reconcileDueWorkflowStepRetries(db, new Date());

      const step = await readStep(stepRunId);
      expect(step.status, testCase.name).toBe(testCase.expectedStepStatus);
      const mark = readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry);
      expect(mark?.state, testCase.name).toBe(testCase.expectedMark);
      expect(await eventsOfType(runId, END_EVENT), testCase.name).toHaveLength(0);
      expect(step.lastDispatchErrorSummary, testCase.name).not.toBe(END_SUMMARY);
      // A released wake stays queued: the seeded slot run fills the agent's only slot,
      // so the wake is admitted (a queued run may be linked to it) but nothing is ever
      // claimed or executed (asserted by the afterAll startedAt guard too).
      if (testCase.expectedMark === "dispatching") {
        const [wake] = await db.select().from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.issueId, issueId),
          eq(agentWakeupRequests.idempotencyKey, `workflow-step-retry:${stepRunId}:1`),
        ));
        expect(wake, testCase.name).toBeDefined();
        expect(wake?.status, testCase.name).toBe("queued");
      }
    }
  });

  it("a not-yet-due retry, a dispatching mark, a step without an issue, and another company's issue are untouched", async () => {
    // not due
    {
      const { companyId, agentId } = await seedCompanyAgent();
      const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
      const issueId = await seedIssue({ companyId, agentId, status: "cancelled" });
      const stepRunId = await seedStepRun({
        runId, stepId: "s1", issueId, status: "pending", retryCount: 1,
        metadata: { workflowRetry: waitingMark(1, new Date(Date.now() + 3_600_000).toISOString()) },
      });
      await reconcileDueWorkflowStepRetries(db, new Date());
      const step = await readStep(stepRunId);
      expect(step.status).toBe("pending");
      expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry)?.state).toBe("waiting");
      expect(await eventsOfType(runId, END_EVENT)).toHaveLength(0);
    }
    // dispatching mark inside the orphan grace: owned by the orphan reconciler, never by rule 2
    {
      const { companyId, agentId } = await seedCompanyAgent();
      const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
      const issueId = await seedIssue({ companyId, agentId, status: "cancelled" });
      const stepRunId = await seedStepRun({
        runId, stepId: "s1", issueId, status: "pending", retryCount: 1,
        metadata: {
          workflowRetry: { ...waitingMark(1, past().toISOString()), state: "dispatching" },
          workflowRetryDispatchingAt: new Date().toISOString(),
        },
      });
      await reconcileDueWorkflowStepRetries(db, new Date());
      const step = await readStep(stepRunId);
      expect(step.status).toBe("pending");
      expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry)?.state).toBe("dispatching");
      expect(await eventsOfType(runId, END_EVENT)).toHaveLength(0);
    }
    // step without an issue
    {
      const { companyId, agentId } = await seedCompanyAgent();
      const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
      const stepRunId = await seedStepRun({
        runId, stepId: "s1", issueId: null, status: "pending", retryCount: 1,
        metadata: { workflowRetry: waitingMark(1, past().toISOString()) },
      });
      await reconcileDueWorkflowStepRetries(db, new Date());
      const step = await readStep(stepRunId);
      expect(step.status).toBe("pending");
      expect(step.lastDispatchErrorSummary).not.toBe(END_SUMMARY);
      expect(await eventsOfType(runId, END_EVENT)).toHaveLength(0);
    }
    // issue of another company
    {
      const { companyId, agentId } = await seedCompanyAgent();
      const otherCompanyId = randomUUID();
      await db.insert(companies).values({
        id: otherCompanyId, name: "OtherCo", status: "active",
        issuePrefix: `OT${otherCompanyId.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
      });
      const foreignIssueId = await seedIssue({ companyId: otherCompanyId, status: "cancelled" });
      const { runId } = await seedRun({ companyId, steps: [{ id: "s1", agentId }] });
      const stepRunId = await seedStepRun({
        runId, stepId: "s1", issueId: foreignIssueId, status: "pending", retryCount: 1,
        metadata: { workflowRetry: waitingMark(1, past().toISOString()) },
      });
      await reconcileDueWorkflowStepRetries(db, new Date());
      const step = await readStep(stepRunId);
      expect(step.status).toBe("pending");
      expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry)?.state).toBe("waiting");
      expect(await eventsOfType(runId, END_EVENT)).toHaveLength(0);
    }
  });
});
