// [purpose] A1-BUG-A 회귀 — 60분 이상 된 실패 workflow run 을 공식 복구/수동 재시도로
//   되살릴 때 run.startedAt 이 복구 시각으로 재설정되어, 직후 stuck reconciler 가 재시도
//   스텝을 workflow_reconciler: step_settled_failed 로 즉시 정산하지 않는다.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  instanceSettings,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  cleanupTerminalBoundaryTables,
} from "./helpers/run-terminal-boundary-fixture.js";
import {
  seedBoundaryIntegrationRun,
  setRunTerminalBoundaryFlag,
  type BoundaryRunWorld,
} from "./helpers/run-terminal-boundary-integration-fixtures.js";
import { callIssueLessRetry } from "./helpers/run-reopen-guard-fixture.js";
import {
  capOwnerAction,
  seedCapExhaustedRun,
  testWake,
} from "./helpers/cap-override-fixtures.js";
import { finalizeRunTerminal } from "../services/workflow/run-terminal-boundary.js";
import { recoverTerminalRun } from "../services/workflow/run-recovery-authority.js";
import { reconcileStuckWorkflowRuns } from "../services/workflow/reconciler.js";
import { scheduleWorkflowStepRetry } from "../services/workflow/step-retry-scheduler.js";
import { dispatchSourceIssueNativeResume } from "../services/workflow/source-issue-native-resume.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping run-recovery-stuck-window tests: ${support.reason ?? "unsupported host"}`);
}

const FAILED_CAUSE = {
  policy: "recovery_deadline_hard",
  discovery: "stuck_diagnostic",
  origin: "reconciler",
  reason: "stuck-window recovery contract",
} as const;
const STUCK_AGE_MS = 75 * 60_000;

let db: Db;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("recovery-stuck-window-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterEach(async () => {
  await db.delete(workflowTransitionEvents);
  await db.delete(instanceSettings);
  await cleanupTerminalBoundaryTables(db);
});

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
  await tempDb.cleanup();
});

type SeededRun = {
  world: BoundaryRunWorld;
  originalStartedAt: Date;
  stepRunId: string;
};

async function seedOldRunningRun(stepId: string): Promise<SeededRun> {
  const originalStartedAt = new Date(Date.now() - STUCK_AGE_MS);
  const world = await seedBoundaryIntegrationRun(db, {
    startedAt: originalStartedAt,
    steps: [{ stepId, status: "running" }],
  });
  const stepRunId = world.stepRunIdsByStep[stepId];
  if (!stepRunId) throw new Error(`missing seeded step run: ${stepId}`);
  return { world, originalStartedAt, stepRunId };
}

async function finalizeSeededRun(seeded: SeededRun, stepId: string): Promise<void> {
  const finalized = await finalizeRunTerminal(db, {
    runId: seeded.world.runId,
    companyId: seeded.world.companyId,
    expectedAuthorityVersion: 0,
    decision: "failed",
    cause: { ...FAILED_CAUSE },
    gatePolicy: "immediate",
    now: new Date(),
    stepRuns: [{
      id: seeded.stepRunId,
      stepId,
      issueId: null,
      status: "running",
      metadata: {},
    }],
  });
  expect(finalized.kind).toBe("finalized");
}

async function recoverSeededRun(seeded: SeededRun) {
  const recoveryNow = new Date();
  const recovered = await recoverTerminalRun(db, {
    runId: seeded.world.runId,
    companyId: seeded.world.companyId,
    expectedAuthorityVersion: 0,
    expectedDecision: "failed",
    recoveryKind: "supervision_tool_retry",
    requestReference: `stuck-window:${seeded.world.runId}`,
    requestedBy: "mission_supervision",
    now: recoveryNow,
  });
  expect(recovered.kind).toBe("recovered");
  if (recovered.kind !== "recovered") throw new Error(`recovery refused: ${recovered.kind}`);
  return { recovered, recoveryNow };
}

async function markStepRetriedRunning(stepRunId: string, startedAt: Date): Promise<void> {
  const [updated] = await db.update(workflowStepRuns)
    .set({
      status: "running",
      startedAt,
      completedAt: null,
      lastDispatchErrorSummary: null,
      metadata: {},
    })
    .where(eq(workflowStepRuns.id, stepRunId))
    .returning({ id: workflowStepRuns.id });
  expect(updated?.id).toBe(stepRunId);
}

const runOf = async (runId: string) =>
  await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).then((rows) => rows[0]);
const stepOf = async (stepRunId: string) =>
  await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId)).then((rows) => rows[0]);

describeEP("terminal recovery resets the stuck-reconciler window", () => {
  it("recoverTerminalRun refreshes an old failed run's startedAt to the recovery time", async () => {
    const seeded = await seedOldRunningRun("tool");
    await finalizeSeededRun(seeded, "tool");

    const { recovered, recoveryNow } = await recoverSeededRun(seeded);

    expect(recovered.run.status).toBe("running");
    expect(recovered.run.startedAt?.getTime()).toBe(recoveryNow.getTime());
    expect((await runOf(seeded.world.runId))?.startedAt?.getTime()).toBe(recoveryNow.getTime());
    expect(recoveryNow.getTime()).toBeGreaterThan(seeded.originalStartedAt.getTime());
  });

  it("a freshly recovered >60m run and its retried running step survive the immediate stuck pass", async () => {
    const seeded = await seedOldRunningRun("tool");
    await finalizeSeededRun(seeded, "tool");
    const { recoveryNow } = await recoverSeededRun(seeded);
    await markStepRetriedRunning(seeded.stepRunId, recoveryNow);

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results.filter((row) => row.runId === seeded.world.runId)).toHaveLength(0);
    expect((await runOf(seeded.world.runId))?.status).toBe("running");
    const step = await stepOf(seeded.stepRunId);
    expect(step?.status).toBe("running");
    expect(step?.lastDispatchErrorSummary).toBeNull();
  });

  it("the non-authority issue-less retry fallback also refreshes startedAt", async () => {
    const seeded = await seedOldRunningRun("tool-1");
    await finalizeSeededRun(seeded, "tool-1");
    const retryStartedBefore = new Date();

    const retried = await callIssueLessRetry(db, seeded.world, "running");

    expect(retried?.stepRunId).toBe(seeded.stepRunId);
    const run = await runOf(seeded.world.runId);
    expect(run?.status).toBe("running");
    expect(run?.startedAt?.getTime()).toBeGreaterThanOrEqual(retryStartedBefore.getTime());
    expect(run?.startedAt?.getTime()).toBeGreaterThan(seeded.originalStartedAt.getTime());
  });

  it("generic step retry refreshes an old failed run's startedAt and survives the stuck pass", async () => {
    const seeded = await seedOldRunningRun("tool-retry");
    await finalizeSeededRun(seeded, "tool-retry");
    const failedStep = await stepOf(seeded.stepRunId);
    if (!failedStep) throw new Error("missing finalized step");
    const retryStartedBefore = new Date();

    const scheduled = await scheduleWorkflowStepRetry(db, {
      companyId: seeded.world.companyId,
      workflowRunId: seeded.world.runId,
      stepRunId: seeded.stepRunId,
      retryNumber: 1,
      maxRetries: 2,
      delaySeconds: 0,
      observedStatus: "failed",
      observedRetryCount: failedStep.retryCount,
      observedCompletedAt: failedStep.completedAt,
      observedLastDispatchRequestId: failedStep.lastDispatchRequestId,
      observedMetadataSnapshot: (failedStep.metadata ?? {}) as Record<string, unknown>,
      errorSummary: failedStep.lastDispatchErrorSummary,
      observedExecutionGeneration: failedStep.executionGeneration,
    });

    expect(scheduled.result).toBe("scheduled");
    const run = await runOf(seeded.world.runId);
    expect(run?.status).toBe("running");
    expect(run?.startedAt?.getTime()).toBeGreaterThanOrEqual(retryStartedBefore.getTime());
    expect(run?.startedAt?.getTime()).toBeGreaterThan(seeded.originalStartedAt.getTime());
    expect((await reconcileStuckWorkflowRuns(db, 60)).filter((row) => row.runId === seeded.world.runId)).toHaveLength(0);
  });

  it("cap-override revival refreshes an old failed run's startedAt and survives the stuck pass", async () => {
    const seededCap = await seedCapExhaustedRun(db);
    const beforeRun = await runOf(seededCap.workflowRunId);
    const revivalStartedBefore = new Date();

    const outcome = await dispatchSourceIssueNativeResume(db, {
      companyId: seededCap.companyId,
      issueId: seededCap.producerIssueId,
      allowBlockedIssue: true,
      ownerAction: capOwnerAction(seededCap),
      wakeFn: testWake(db),
    });

    expect(outcome.kind).toBe("cap_override_applied");
    const run = await runOf(seededCap.workflowRunId);
    expect(run?.status).toBe("running");
    expect(run?.startedAt?.getTime()).toBeGreaterThanOrEqual(revivalStartedBefore.getTime());
    expect(run?.startedAt?.getTime()).toBeGreaterThan(beforeRun?.startedAt?.getTime() ?? 0);
    expect((await reconcileStuckWorkflowRuns(db, 60)).filter((row) => row.runId === seededCap.workflowRunId)).toHaveLength(0);
  });

  it("still settles a genuinely stuck running run older than 60 minutes", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const seeded = await seedOldRunningRun("tool");

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      expect.objectContaining({ runId: seeded.world.runId, action: "recovered" }),
    ]);
    expect((await runOf(seeded.world.runId))?.status).toBe("failed");
    const step = await stepOf(seeded.stepRunId);
    expect(step?.status).toBe("failed");
    expect(step?.lastDispatchErrorSummary).toBe("workflow_reconciler: step_settled_failed");
  });
});
