import { and, eq } from "drizzle-orm";
import { workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import { isAdoptProducerEditsEligible } from "../missions/owner-action-class-cap.js";
import { CHECKPOINT_PAUSE_TTL_HOURS, isCheckpointModelEnabledForMission } from "./checkpoint-model-flag.js";
import { insertCheckpointTransitionEvent, type CheckpointTx } from "./checkpoint-stale-consumer.js";
import type { ReconciliationResult } from "./reconciler.js";

type StepRun = typeof workflowStepRuns.$inferSelect;
type Run = typeof workflowRuns.$inferSelect;
const REOPEN_STATUSES = ["failed", "skipped"] as const;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function hasStructuredBytesMismatchRecovery(metadata: unknown): boolean {
  const invocation = asRecord(asRecord(metadata).toolInvocation);
  const diagnostic = asRecord(invocation.workProductSelectorDiagnostic);
  return diagnostic.kind === "bytes_mismatch" || isAdoptProducerEditsEligible(invocation);
}

export function pauseReferenceAt(
  run: Partial<Pick<Run, "startedAt" | "createdAt">>,
  rows: readonly (Pick<StepRun, "status"> & Partial<Pick<StepRun, "completedAt">>)[],
): Date {
  const terminalAts = rows
    .filter((row) => (REOPEN_STATUSES as readonly string[]).includes(row.status) && row.completedAt)
    .map((row) => row.completedAt!.getTime());
  if (terminalAts.length > 0) return new Date(Math.min(...terminalAts));
  return run.startedAt ?? run.createdAt ?? new Date(0);
}

async function hasStructuredNonSelfHealingFailedStep(db: Db, workflowRunId: string): Promise<boolean> {
  const rows = await db.select({ metadata: workflowStepRuns.metadata })
    .from(workflowStepRuns)
    .where(and(
      eq(workflowStepRuns.workflowRunId, workflowRunId),
      eq(workflowStepRuns.status, "failed"),
    ));
  return rows.some((row) => hasStructuredBytesMismatchRecovery(row.metadata));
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
  if (await hasStructuredNonSelfHealingFailedStep(db, input.run.id)) return null;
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
