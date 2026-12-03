import { and, eq, inArray, sql } from "drizzle-orm";
import { workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { conflict, unprocessable } from "../../errors.js";
import { lockUnreplacedRun } from "./run-replacement-guard.js";
import { resumeWorkflowRun } from "./workflow-store.js";
import { latestTerminalDecision, recoverTerminalRun } from "./run-recovery-authority.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS, CHECKPOINT_PAUSE_TTL_HOURS, isCheckpointModelEnabledForMission } from "./checkpoint-model-flag.js";
import type { WorkflowStep } from "./dag-engine.js";
import type { ReconciliationResult } from "./reconciler.js";
type StepRun = typeof workflowStepRuns.$inferSelect;
type Run = typeof workflowRuns.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
const REOPEN_STATUSES = ["failed", "skipped"] as const;
const IDEMPOTENT_STATUSES = new Set(["pending", "running", "queued"]);
const CLEAR_METADATA_KEYS = [
  "toolResult", "toolInvocation", "toolQueue", "cacheHit", "concurrencyBlocked",
  "controlFlowSkipped", "failureCascadeSkipped", "ownerToolRetry", "retentionDeleted", "workflowRetryExhaustion",
] as const;
function metadataForReopen(metadata: unknown, action: "continue" | "rerun_step", now: Date, retryNumber: number): Record<string, unknown> {
  const next = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? { ...(metadata as Record<string, unknown>) }
    : {};
  for (const key of CLEAR_METADATA_KEYS) delete next[key];
  next.checkpointReopen = { schemaVersion: 1, action, at: now.toISOString() };
  next.workflowRetry = {
    state: "waiting", retryNumber, maxRetries: CHECKPOINT_MAX_STEP_ATTEMPTS,
    nextEligibleAt: now.toISOString(), sourceRequestId: null,
    sourceCompletedAt: null, lastErrorSummary: null,
  };
  return next;
}
async function insertCheckpointEvent(
  db: Tx,
  input: {
    run: Pick<Run, "id" | "companyId" | "missionId">;
    eventType: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
    stepRunId?: string | null;
  },
): Promise<void> {
  await db.insert(workflowTransitionEvents).values({
    companyId: input.run.companyId,
    missionId: input.run.missionId ?? null,
    workflowRunId: input.run.id,
    workflowStepRunId: input.stepRunId ?? null,
    eventType: input.eventType,
    layer: "checkpoint_model",
    decision: input.eventType,
    reasonCode: input.eventType,
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
  }).onConflictDoNothing();
}
async function ensureRunRunning(
  db: Tx,
  input: { run: Run; companyId: string; requestReference: string; now: Date },
): Promise<{ generationBumped: boolean; resumed: boolean }> {
  const { run } = input;
  if (run.status === "running") return { generationBumped: false, resumed: false };
  if (run.status !== "failed") {
    throw conflict(`workflow_run_resume_not_allowed: status ${run.status} is not resumable`);
  }
  const decision = await latestTerminalDecision(db as unknown as Db, run.id, input.companyId);
  if (decision && decision.decidedAuthorityVersion === run.dispatchAuthorityVersion) {
    const recovered = await recoverTerminalRun(db as unknown as Db, {
      runId: run.id,
      companyId: input.companyId,
      expectedAuthorityVersion: run.dispatchAuthorityVersion,
      expectedDecision: "failed",
      recoveryKind: "manual_resume",
      requestReference: input.requestReference,
      requestedBy: "checkpoint_model",
      now: input.now,
    });
    if (recovered.kind === "recovered") return { generationBumped: true, resumed: true };
    if (recovered.kind === "already_consumed") return { generationBumped: true, resumed: true };
    throw conflict(`workflow_run_resume_denied: ${recovered.kind}`);
  }
  const resumedRun = await resumeWorkflowRun(db as unknown as Db, run.id, input.companyId);
  if (!resumedRun) throw conflict("workflow_run_resume_conflict");
  return { generationBumped: false, resumed: true };
}
function dependencyStepIds(step: WorkflowStep): string[] {
  return [...new Set([
    ...(step.dependencies ?? []),
    ...(step.dependsOn ?? []),
    ...(step.conditionalDependencies ?? [])
      .filter((edge) => edge.isBackEdge !== true)
      .map((edge) => edge.stepId),
  ].filter((id): id is string => typeof id === "string"))];
}
function downstreamStepIds(steps: WorkflowStep[], roots: ReadonlySet<string>): Set<string> {
  const children = new Map<string, string[]>();
  for (const step of steps) for (const parent of dependencyStepIds(step)) children.set(parent, [...children.get(parent) ?? [], step.id]);
  const seen = new Set<string>();
  const visit = (id: string) => {
    for (const child of children.get(id) ?? []) if (!seen.has(child)) { seen.add(child); visit(child); }
  };
  for (const root of roots) visit(root);
  return seen;
}
async function reopenStepRow(
  db: Tx,
  input: { row: StepRun; action: "continue" | "rerun_step"; incrementRetry: boolean; now: Date },
): Promise<boolean> {
  const retryCount = input.row.retryCount ?? 0;
  if (retryCount >= CHECKPOINT_MAX_STEP_ATTEMPTS) return false;
  const patch: Partial<typeof workflowStepRuns.$inferInsert> = {
    status: "pending",
    startedAt: null,
    completedAt: null,
    lastDispatchRequestId: null,
    lastDispatchAttemptAt: null,
    lastDispatchAcceptedAt: null,
    lastDispatchErrorAt: null,
    lastDispatchErrorSummary: null,
    metadata: metadataForReopen(input.row.metadata, input.action, input.now, retryCount + 1),
  };
  if (input.incrementRetry) patch.retryCount = sql`${workflowStepRuns.retryCount} + 1` as unknown as number;
  const [changed] = await db.update(workflowStepRuns).set(patch).where(and(
    eq(workflowStepRuns.id, input.row.id),
    eq(workflowStepRuns.workflowRunId, input.row.workflowRunId),
    inArray(workflowStepRuns.status, [...REOPEN_STATUSES]),
    eq(workflowStepRuns.executionGeneration, input.row.executionGeneration),
    eq(workflowStepRuns.retryCount, retryCount),
  )).returning({ id: workflowStepRuns.id });
  if (!changed) throw new Error("checkpoint_step_reopen_cas_lost");
  return true;
}
export type CheckpointContinueOutcome = { runId: string; shouldSync: boolean; idempotent: boolean; reopenedStepRunIds: string[]; cappedStepRunIds: string[] };
/** Canary-only coarse continue: reopens failed/skipped checkpoint remainder rows, never completed checkpoints. */
export async function continueCheckpointRun(
  db: Db,
  input: { runId: string; companyId: string; steps: WorkflowStep[]; now?: Date },
): Promise<CheckpointContinueOutcome> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const locked = await lockUnreplacedRun(tx as unknown as Db, input.runId, input.companyId);
    if (!locked) throw new Error(`Workflow run not found: ${input.runId}`);
    const wasRunning = locked.status === "running";
    const resumed = await ensureRunRunning(tx, {
      run: locked,
      companyId: input.companyId,
      requestReference: `checkpoint-continue:${locked.id}:${locked.dispatchAuthorityVersion}`,
      now,
    });
    const rows = await tx.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.workflowRunId, locked.id))
      .orderBy(workflowStepRuns.id)
      .for("update");
    const failedRoots = new Set(rows.filter((row) => row.status === "failed" && (row.retryCount ?? 0) < CHECKPOINT_MAX_STEP_ATTEMPTS).map((row) => row.stepId));
    const downstream = downstreamStepIds(input.steps, failedRoots);
    const candidates = rows.filter((row) => {
      if (row.status === "failed") return true;
      if (row.status !== "skipped") return false;
      const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata as Record<string, unknown> : {};
      if (metadata.controlFlowSkipped === true && metadata.failureCascadeSkipped !== true) return false;
      return metadata.failureCascadeSkipped === true || downstream.has(row.stepId);
    });
    const reopenedStepRunIds: string[] = [];
    const cappedStepRunIds: string[] = [];
    for (const row of candidates) {
      const reopened = row.status === "skipped" && (row.retryCount ?? 0) >= CHECKPOINT_MAX_STEP_ATTEMPTS
        ? false
        : await reopenStepRow(tx, {
          row,
          action: "continue",
          incrementRetry: row.status === "failed",
          now,
        });
      if (reopened) reopenedStepRunIds.push(row.id);
      else cappedStepRunIds.push(row.id);
    }
    const shouldSync = resumed.resumed || reopenedStepRunIds.length > 0;
    const idempotent = wasRunning && reopenedStepRunIds.length === 0;
    if (!idempotent || cappedStepRunIds.length > 0) await insertCheckpointEvent(tx, {
      run: locked,
      eventType: "workflow_checkpoint_continue",
      idempotencyKey: `checkpoint-continue:${locked.id}:${locked.dispatchAuthorityVersion}:${reopenedStepRunIds.length}:${cappedStepRunIds.length}`,
      payload: { schemaVersion: 1, reopenedStepRunIds, cappedStepRunIds, maxStepAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS, generationBumped: resumed.generationBumped, idempotent },
    });
    return { runId: locked.id, shouldSync, idempotent, reopenedStepRunIds, cappedStepRunIds };
  });
}
export type CheckpointRerunOutcome = { stepRunId: string; retryCount: number; runResumed?: boolean; status?: string; idempotent: boolean };
/** Canary-only generalized rerun_step. Status-indiscriminate across failed/skipped, never effect-indiscriminate. */
export async function rerunCheckpointStep(
  db: Db,
  input: { companyId: string; runId: string; stepRunId: string; stepId: string; steps: WorkflowStep[]; now?: Date },
): Promise<CheckpointRerunOutcome | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const locked = await lockUnreplacedRun(tx as unknown as Db, input.runId, input.companyId);
    if (!locked) return null;
    const rows = await tx.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.workflowRunId, locked.id))
      .orderBy(workflowStepRuns.id)
      .for("update");
    const row = rows.find((candidate) => candidate.id === input.stepRunId && candidate.stepId === input.stepId);
    if (!row) return null;
    if (IDEMPOTENT_STATUSES.has(row.status)) {
      return { stepRunId: row.id, status: row.status, retryCount: row.retryCount ?? 0, idempotent: true as const };
    }
    if (!(REOPEN_STATUSES as readonly string[]).includes(row.status)) {
      throw unprocessable(`checkpoint_rerun_status_not_reopenable: ${row.status}`);
    }
    const step = input.steps.find((candidate) => candidate.id === input.stepId);
    if (!step) throw unprocessable("checkpoint_rerun_step_not_in_execution_definition");
    if ((step.type ?? "") === "workflow") throw unprocessable("checkpoint_rerun_workflow_child_not_supported");
    const retryCount = row.retryCount ?? 0;
    if (retryCount >= CHECKPOINT_MAX_STEP_ATTEMPTS) {
      throw unprocessable("checkpoint_step_attempt_cap_exceeded", {
        maxStepAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS,
        retryCount,
      });
    }
    const resumed = await ensureRunRunning(tx, {
      run: locked,
      companyId: input.companyId,
      requestReference: `checkpoint-rerun:${row.id}:${locked.dispatchAuthorityVersion}:${retryCount + 1}`,
      now,
    });
    const current = rows.find((candidate) => candidate.id === row.id)!;
    const effectiveRow = resumed.generationBumped
      ? { ...current, executionGeneration: current.executionGeneration + 1 }
      : current;
    await reopenStepRow(tx, { row: effectiveRow, action: "rerun_step", incrementRetry: true, now });
    await insertCheckpointEvent(tx, {
      run: locked,
      stepRunId: row.id,
      eventType: "workflow_checkpoint_rerun_step",
      idempotencyKey: `checkpoint-rerun:${row.id}:${effectiveRow.executionGeneration}:${retryCount + 1}`,
      payload: {
        schemaVersion: 1,
        stepId: row.stepId,
        priorStatus: row.status,
        retryCount: retryCount + 1,
        maxStepAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS,
        generationBumped: resumed.generationBumped,
      },
    });
    return { stepRunId: row.id, retryCount: retryCount + 1, runResumed: resumed.resumed, idempotent: false as const };
  });
}
function pauseReferenceAt(run: Partial<Pick<Run, "startedAt" | "createdAt">>, rows: readonly (Pick<StepRun, "status"> & Partial<Pick<StepRun, "completedAt">>)[]): Date {
  const terminalAts = rows
    .filter((row) => (REOPEN_STATUSES as readonly string[]).includes(row.status) && row.completedAt)
    .map((row) => row.completedAt!.getTime());
  if (terminalAts.length > 0) return new Date(Math.min(...terminalAts));
  return run.startedAt ?? run.createdAt ?? new Date(0);
}
/** Returns a deferred result while the canary checkpoint pause is inside the outer TTL fuse. */
export async function deferCheckpointReconcilerIfRetained(
  db: Db,
  input: {
    run: Pick<Run, "id" | "companyId" | "missionId"> & Partial<Pick<Run, "startedAt" | "createdAt">>;
    stepRows: readonly (Pick<StepRun, "id" | "status"> & Partial<Pick<StepRun, "completedAt">>)[];
    pendingStepRows: readonly (Pick<StepRun, "id" | "status"> & Partial<Pick<StepRun, "completedAt">>)[];
    kind: "stuck" | "deadlock"; now: Date;
  },
): Promise<ReconciliationResult | null> {
  if (!isCheckpointModelEnabledForMission(input.run.missionId)) return null;
  if (input.pendingStepRows.length === 0) return null;
  const pauseStartedAt = pauseReferenceAt(input.run, input.stepRows);
  const ttlMs = CHECKPOINT_PAUSE_TTL_HOURS * 60 * 60 * 1000;
  const ageMs = input.now.getTime() - pauseStartedAt.getTime();
  if (!Number.isFinite(ageMs) || ageMs > ttlMs) return null;
  const payload = {
    schemaVersion: 1,
    safety_net_not_fired_reason: "checkpoint_pause_retained",
    checkpointPauseStartedAt: pauseStartedAt.toISOString(),
    checkpointPauseTtlHours: CHECKPOINT_PAUSE_TTL_HOURS,
    pendingStepRunIds: input.pendingStepRows.map((row) => row.id),
    reconcilerKind: input.kind,
  };
  await insertCheckpointEvent(db as unknown as Tx, {
    run: input.run,
    eventType: "checkpoint_reconciler_deferred",
    idempotencyKey: `checkpoint-reconciler-deferred:${input.run.id}:${input.kind}:${pauseStartedAt.toISOString()}`,
    payload,
  });
  return {
    runId: input.run.id,
    action: "deferred",
    reason: "checkpoint_reconciler_deferred: safety_net_not_fired_reason=checkpoint_pause_retained",
  };
}
