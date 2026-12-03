import { and, eq } from "drizzle-orm";
import { workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { conflict, unprocessable } from "../../errors.js";
import { lockUnreplacedRun } from "./run-replacement-guard.js";
import { resumeWorkflowRun } from "./workflow-store.js";
import { latestTerminalDecision, recoverTerminalRun } from "./run-recovery-authority.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS, CHECKPOINT_PAUSE_TTL_HOURS, isCheckpointModelEnabledForMission } from "./checkpoint-model-flag.js";
import { normalizeRecord } from "./dag-metadata-helpers.js";
import type { WorkflowStep } from "./dag-engine.js";
import type { ReconciliationResult } from "./reconciler.js";
import { workflowChildStepIds } from "./workflow-step-run-maintenance.js";
import { resetStaleIfControlNodesForResume } from "./control-flow/control-node-executor.js";
import { loadBackEdgeRejectedQaStepRunIds } from "./checkpoint-recovery-guards.js";
import {
  assertMissionOpenForCheckpointReopen,
  findStaleCompletedConsumers,
  forwardConsumerPredecessorIds,
  forwardDownstreamStepIds,
  insertCheckpointTransitionEvent,
  loadProtectedPublishedStepIds,
  reopenCheckpointRow,
  type CheckpointTx,
} from "./checkpoint-stale-consumer.js";

type StepRun = typeof workflowStepRuns.$inferSelect;
type Run = typeof workflowRuns.$inferSelect;
const REOPEN_STATUSES = ["failed", "skipped"] as const;
const IDEMPOTENT_STATUSES = new Set(["pending", "running", "queued"]);

async function ensureRunRunning(
  db: CheckpointTx,
  input: { run: Run; companyId: string; requestReference: string; now: Date },
): Promise<{ generationBumped: boolean; resumed: boolean }> {
  const { run } = input;
  if (run.status === "running") return { generationBumped: false, resumed: false };
  if (run.status !== "failed") throw conflict(`workflow_run_resume_not_allowed: status ${run.status} is not resumable`);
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
    if (recovered.kind === "recovered" || recovered.kind === "already_consumed") return { generationBumped: true, resumed: true };
    throw conflict(`workflow_run_resume_denied: ${recovered.kind}`);
  }
  const resumedRun = await resumeWorkflowRun(db as unknown as Db, run.id, input.companyId);
  if (!resumedRun) throw conflict("workflow_run_resume_conflict");
  return { generationBumped: false, resumed: true };
}

export type CheckpointContinueOutcome = {
  runId: string;
  shouldSync: boolean;
  idempotent: boolean;
  reopenedStepRunIds: string[];
  cappedStepRunIds: string[];
  staleIfResetCount: number;
};

/** Canary-only coarse continue: reopens failed/skipped remainder and stale completed consumers, never fresh/published checkpoints. */
export async function continueCheckpointRun(
  db: Db,
  input: { runId: string; companyId: string; steps: WorkflowStep[]; now?: Date },
): Promise<CheckpointContinueOutcome> {
  const now = input.now ?? new Date();
  const stepById = new Map(input.steps.map((step) => [step.id, step]));
  return db.transaction(async (tx) => {
    const locked = await lockUnreplacedRun(tx as unknown as Db, input.runId, input.companyId);
    if (!locked) throw new Error(`Workflow run not found: ${input.runId}`);
    await assertMissionOpenForCheckpointReopen(tx, locked);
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
    const protectedStepIds = await loadProtectedPublishedStepIds(tx, { companyId: input.companyId, steps: input.steps, rows });
    const backEdgeRejectedQaStepRunIds = await loadBackEdgeRejectedQaStepRunIds(tx, { companyId: input.companyId, runId: locked.id, steps: input.steps, rows });
    const workflowChildIds = workflowChildStepIds(input.steps);
    const stopAt = new Set([...protectedStepIds, ...workflowChildIds]);
    const failedRoots = new Set(rows.filter((row) => stepById.has(row.stepId) && row.status === "failed" && !backEdgeRejectedQaStepRunIds.has(row.id) && (row.retryCount ?? 0) < CHECKPOINT_MAX_STEP_ATTEMPTS).map((row) => row.stepId));
    const failedDownstream = forwardDownstreamStepIds(input.steps, failedRoots, stopAt);
    const staleAnalysis = findStaleCompletedConsumers({ steps: input.steps, rows, protectedStepIds });
    const staleConsumerIds = new Set(staleAnalysis.staleConsumers.map((entry) => entry.row.id));
    const staleSkippedIds = new Set(staleAnalysis.skippedDownstream.map((row) => row.id));

    const reopenedStepRunIds: string[] = [];
    const cappedStepRunIds: string[] = [];
    for (const row of rows) {
      if (!stepById.has(row.stepId)) continue;
      let incrementRetry = false;
      let reason: string | undefined;
      if (row.status === "failed" && !backEdgeRejectedQaStepRunIds.has(row.id)) {
        incrementRetry = true;
      } else if (staleConsumerIds.has(row.id)) {
        incrementRetry = true;
        reason = "stale_upstream";
      } else if (row.status === "skipped") {
        const meta = normalizeRecord(row.metadata);
        const eligibleFromFail = !(meta.controlFlowSkipped === true && meta.failureCascadeSkipped !== true)
          && (meta.failureCascadeSkipped === true || failedDownstream.has(row.stepId))
          && !stopAt.has(row.stepId);
        if (!staleSkippedIds.has(row.id) && !eligibleFromFail) continue;
        reason = staleSkippedIds.has(row.id) ? "stale_upstream_downstream_skip_clear" : undefined;
      } else {
        continue;
      }
      const reopened = !incrementRetry && (row.retryCount ?? 0) >= CHECKPOINT_MAX_STEP_ATTEMPTS
        ? false
        : await reopenCheckpointRow(tx, {
          row,
          step: stepById.get(row.stepId),
          action: "continue",
          reason,
          incrementRetry,
          bumpGeneration: !resumed.generationBumped,
          now,
        });
      if (reopened) reopenedStepRunIds.push(row.id);
      else cappedStepRunIds.push(row.id);
    }
    const staleIfResetCount = await resetStaleIfControlNodesForResume({
      db: tx as unknown as Db, companyId: input.companyId, workflowRunId: locked.id, steps: input.steps,
    });
    const allCapped = [...new Set([...cappedStepRunIds, ...staleAnalysis.cappedStepRunIds])];
    const shouldSync = resumed.resumed || reopenedStepRunIds.length > 0 || staleIfResetCount > 0;
    const idempotent = wasRunning && reopenedStepRunIds.length === 0 && staleIfResetCount === 0;
    if (!idempotent || allCapped.length > 0) {
      const staleSuffix = staleIfResetCount > 0 ? `:${staleIfResetCount}:${now.getTime()}` : "";
      await insertCheckpointTransitionEvent(tx, {
        run: locked,
        eventType: "workflow_checkpoint_continue",
        idempotencyKey: `checkpoint-continue:${locked.id}:${locked.dispatchAuthorityVersion}:${reopenedStepRunIds.length}:${allCapped.length}${staleSuffix}`,
        payload: {
          schemaVersion: 1, reopenedStepRunIds, cappedStepRunIds: allCapped, staleIfResetCount,
          maxStepAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS, generationBumped: resumed.generationBumped, idempotent,
        },
      });
    }
    return { runId: locked.id, shouldSync, idempotent, reopenedStepRunIds, cappedStepRunIds: allCapped, staleIfResetCount };
  });
}

export type CheckpointRerunOutcome = {
  stepRunId: string;
  retryCount: number;
  runResumed?: boolean;
  status?: string;
  idempotent: boolean;
  clearedDownstreamStepRunIds?: string[];
};

/** Canary-only generalized rerun_step. Reopens failed/skipped or stale/board-overridden completed steps, never published steps. */
export async function rerunCheckpointStep(
  db: Db,
  input: { companyId: string; runId: string; stepRunId: string; stepId: string; steps: WorkflowStep[]; allowCompletedRerun?: boolean; now?: Date },
): Promise<CheckpointRerunOutcome | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const locked = await lockUnreplacedRun(tx as unknown as Db, input.runId, input.companyId);
    if (!locked) return null;
    await assertMissionOpenForCheckpointReopen(tx, locked);
    const rows = await tx.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.workflowRunId, locked.id))
      .orderBy(workflowStepRuns.id)
      .for("update");
    const row = rows.find((candidate) => candidate.id === input.stepRunId && candidate.stepId === input.stepId);
    if (!row) return null;
    if (IDEMPOTENT_STATUSES.has(row.status)) {
      return { stepRunId: row.id, status: row.status, retryCount: row.retryCount ?? 0, idempotent: true as const };
    }
    const step = input.steps.find((candidate) => candidate.id === input.stepId);
    if (!step) throw unprocessable("checkpoint_rerun_step_not_in_execution_definition");
    if ((step.type ?? "") === "workflow") throw unprocessable("checkpoint_rerun_workflow_child_not_supported");

    const protectedStepIds = await loadProtectedPublishedStepIds(tx, { companyId: locked.companyId, steps: input.steps, rows });
    let reopenReason = "status_reopen";
    const staleUpstreamStepIds: string[] = [];
    if (row.status === "completed") {
      if (protectedStepIds.has(row.stepId)) throw unprocessable("checkpoint_rerun_published_step_not_reopenable");
      const rowByStepId = new Map(rows.map((candidate) => [candidate.stepId, candidate]));
      if (row.completedAt !== null) {
        const consumerMs = row.completedAt.getTime();
        for (const predId of forwardConsumerPredecessorIds(step)) {
          const pred = rowByStepId.get(predId);
          if (pred && pred.status === "completed" && pred.completedAt !== null && pred.completedAt.getTime() > consumerMs) {
            staleUpstreamStepIds.push(predId);
          }
        }
      }
      if (staleUpstreamStepIds.length === 0 && input.allowCompletedRerun !== true) {
        throw unprocessable("checkpoint_rerun_status_not_reopenable: completed");
      }
      reopenReason = staleUpstreamStepIds.length > 0 ? "stale_upstream" : "operator_override";
    } else if (!(REOPEN_STATUSES as readonly string[]).includes(row.status)) {
      throw unprocessable(`checkpoint_rerun_status_not_reopenable: ${row.status}`);
    }

    const retryCount = row.retryCount ?? 0;
    if (retryCount >= CHECKPOINT_MAX_STEP_ATTEMPTS) {
      throw unprocessable("checkpoint_step_attempt_cap_exceeded", { maxStepAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS, retryCount });
    }
    const resumed = await ensureRunRunning(tx, {
      run: locked,
      companyId: input.companyId,
      requestReference: `checkpoint-rerun:${row.id}:${locked.dispatchAuthorityVersion}:${retryCount + 1}`,
      now,
    });
    const activeRows = resumed.generationBumped
      ? await tx.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, locked.id)).orderBy(workflowStepRuns.id).for("update")
      : rows;
    const effectiveRow = activeRows.find((candidate) => candidate.id === row.id)!;
    await reopenCheckpointRow(tx, { row: effectiveRow, step, action: "rerun_step", reason: reopenReason, incrementRetry: true, bumpGeneration: !resumed.generationBumped, now });

    const workflowChildIds = workflowChildStepIds(input.steps);
    const stopAt = new Set([...protectedStepIds, ...workflowChildIds]);
    const downstream = forwardDownstreamStepIds(input.steps, new Set([row.stepId]), stopAt);
    const clearedDownstreamStepRunIds: string[] = [];
    for (const candidate of activeRows) {
      if (candidate.id === effectiveRow.id || !downstream.has(candidate.stepId) || candidate.status !== "skipped" || stopAt.has(candidate.stepId)) continue;
      const meta = normalizeRecord(candidate.metadata);
      if (meta.controlFlowSkipped !== true && meta.failureCascadeSkipped !== true) continue;
      const cleared = await reopenCheckpointRow(tx, {
        row: candidate, step: input.steps.find((s) => s.id === candidate.stepId),
        action: "rerun_step", reason: "rerun_downstream_skip_clear", incrementRetry: false, bumpGeneration: !resumed.generationBumped, now,
      });
      if (cleared) clearedDownstreamStepRunIds.push(candidate.id);
    }

    await insertCheckpointTransitionEvent(tx, {
      run: locked,
      stepRunId: row.id,
      eventType: "workflow_checkpoint_rerun_step",
      idempotencyKey: `checkpoint-rerun:${row.id}:${effectiveRow.executionGeneration + (resumed.generationBumped ? 0 : 1)}:${retryCount + 1}`,
      payload: {
        schemaVersion: 1, stepId: row.stepId, priorStatus: row.status, reopenReason, staleUpstreamStepIds,
        clearedDownstreamStepRunIds, retryCount: retryCount + 1, maxStepAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS, generationBumped: resumed.generationBumped,
      },
    });
    return { stepRunId: row.id, retryCount: retryCount + 1, runResumed: resumed.resumed, idempotent: false as const, clearedDownstreamStepRunIds };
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
    kind: "stuck" | "deadlock";
    now: Date;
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
  await insertCheckpointTransitionEvent(db as unknown as CheckpointTx, {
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
