import { workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { operatorDecisionWriteService } from "../operator-decisions-write.js";
import type { CheckpointEvidenceEnvelope } from "./checkpoint-evidence.js";
import { continueCheckpointRun, rerunCheckpointStep } from "./checkpoint-coarse-recovery.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS, CHECKPOINT_PAUSE_TTL_HOURS } from "./checkpoint-model-flag.js";
import {
  assertMissionOpenForCheckpointReopen,
  loadProtectedPublishedStepIds,
  type CheckpointTx,
} from "./checkpoint-stale-consumer.js";
import { syncWorkflowRunState, type WorkflowStep } from "./dag-engine.js";
import { buildGateAEscalationCardInput } from "./decision-gate-a-options.js";
import type { DecisionGateVerdict } from "./decision-gate-plugin.js";
import type { StepCheckpointAttempt } from "./step-checkpoint-identity.js";
import { scheduleWorkflowStepRetry } from "./step-retry-scheduler.js";

const MIN_WAIT_BACKOFF_MIN = 1;
const MAX_WAIT_BACKOFF_MIN = 120;
const GATE_A_SYSTEM_ACTOR = { type: "user" as const, id: "system:decision-gate-a" };

type RunRow = typeof workflowRuns.$inferSelect;
type StepRunRow = typeof workflowStepRuns.$inferSelect;

export interface ExecuteGateAVerdictInput {
  run: RunRow;
  stepRun: StepRunRow;
  steps: WorkflowStep[];
  stepDef: WorkflowStep | undefined;
  evidence: CheckpointEvidenceEnvelope;
  verdict: DecisionGateVerdict;
  attempt: StepCheckpointAttempt;
  now: Date;
  pauseStartedAt: Date;
  capped?: boolean;
}

export interface ExecuteGateAVerdictResult {
  executed: boolean;
  action: "continue" | "rerun_step" | "wait" | "escalate" | "skipped";
  outcome: string;
  operatorDecisionId?: string;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function isConflictFenceError(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409;
}

async function createEscalationCard(
  db: Db,
  input: ExecuteGateAVerdictInput,
  reasonOverride?: string,
): Promise<ExecuteGateAVerdictResult> {
  const payload = buildGateAEscalationCardInput({
    attempt: input.attempt,
    workflowId: input.run.workflowId,
    issueId: input.stepRun.issueId,
    evidence: input.evidence,
    verdictReason: reasonOverride ?? input.verdict.reason,
    proposedOptions: input.verdict.proposedOptions,
    capped: input.capped,
  });
  try {
    const created = await operatorDecisionWriteService(db).create(input.run.companyId, payload, GATE_A_SYSTEM_ACTOR);
    return {
      executed: true,
      action: "escalate",
      outcome: created.replayed ? "card_replayed" : "card_created",
      operatorDecisionId: created.decision.id,
    };
  } catch (err) {
    if (isConflictFenceError(err)) {
      return { executed: false, action: "skipped", outcome: "mission_or_run_fenced" };
    }
    logger.warn(
      { err, workflowRunId: input.run.id, stepRunId: input.stepRun.id },
      "Gate A escalation card creation failed (fail-open)",
    );
    return { executed: false, action: "escalate", outcome: "escalation_failed" };
  }
}

async function executeWaitBackoff(
  db: Db,
  input: ExecuteGateAVerdictInput,
): Promise<ExecuteGateAVerdictResult> {
  const rawMin = input.verdict.backoffMinutes;
  if (typeof rawMin !== "number" || !Number.isFinite(rawMin) || rawMin <= 0) {
    return createEscalationCard(db, input, `${input.verdict.reason} (invalid wait backoffMinutes)`);
  }
  if (input.run.status !== "running" || input.stepRun.status !== "failed") {
    return createEscalationCard(db, input, `${input.verdict.reason} (wait requires running run and failed step)`);
  }

  try {
    await db.transaction(async (tx) => {
      await assertMissionOpenForCheckpointReopen(tx as unknown as CheckpointTx, input.run);
      const protectedIds = await loadProtectedPublishedStepIds(tx as unknown as CheckpointTx, {
        companyId: input.run.companyId,
        steps: input.steps,
        rows: [input.stepRun],
      });
      if (protectedIds.has(input.stepRun.stepId)) {
        throw new HttpError(422, "checkpoint_wait_published_step_protected");
      }
    });
  } catch (err) {
    if (isConflictFenceError(err)) {
      return { executed: false, action: "skipped", outcome: "mission_or_run_fenced" };
    }
    return createEscalationCard(db, input, `${input.verdict.reason} (protected step fenced wait)`);
  }

  const clampedMin = Math.min(MAX_WAIT_BACKOFF_MIN, Math.max(MIN_WAIT_BACKOFF_MIN, rawMin));
  const delaySeconds = Math.round(clampedMin * 60);
  const res = await scheduleWorkflowStepRetry(db, {
    companyId: input.run.companyId,
    workflowRunId: input.run.id,
    stepRunId: input.stepRun.id,
    retryNumber: (input.stepRun.retryCount ?? 0) + 1,
    maxRetries: CHECKPOINT_MAX_STEP_ATTEMPTS,
    delaySeconds,
    observedStatus: input.stepRun.status,
    observedRetryCount: input.stepRun.retryCount ?? 0,
    observedCompletedAt: input.stepRun.completedAt,
    observedLastDispatchRequestId: input.stepRun.lastDispatchRequestId,
    observedMetadataSnapshot: asRecord(input.stepRun.metadata),
    errorSummary: input.stepRun.lastDispatchErrorSummary ?? input.evidence.error.code,
    observedExecutionGeneration: input.stepRun.executionGeneration,
  });
  return res.result === "scheduled"
    ? { executed: true, action: "wait", outcome: "retry_scheduled" }
    : { executed: false, action: "wait", outcome: "already_changed" };
}

/** Executes a Gate A verdict in live "on" mode with strict P0-33/P0-46/published/cap/TTL fences. */
export async function executeGateAVerdict(
  db: Db,
  input: ExecuteGateAVerdictInput,
): Promise<ExecuteGateAVerdictResult> {
  const ttlMs = CHECKPOINT_PAUSE_TTL_HOURS * 3_600_000;
  const pauseAgeMs = input.now.getTime() - input.pauseStartedAt.getTime();
  if (!Number.isFinite(pauseAgeMs) || pauseAgeMs > ttlMs) {
    return { executed: false, action: "skipped", outcome: "pause_ttl_expired" };
  }

  const isCapped = input.capped === true
    || Math.max(input.stepRun.retryCount ?? 0, input.evidence.attempts.retryCount) >= CHECKPOINT_MAX_STEP_ATTEMPTS;
  if (isCapped) {
    return createEscalationCard(db, { ...input, capped: true }, input.verdict.reason);
  }

  const action = input.verdict.action;
  const eligible = input.evidence.availableActions.find((entry) => entry.action === action)?.eligible === true;
  if (!eligible || (action !== "continue" && action !== "rerun_step" && action !== "wait" && action !== "escalate")) {
    return createEscalationCard(
      db,
      input,
      `${input.verdict.reason} (action '${action}' ineligible; failing closed to escalate)`,
    );
  }

  if (action === "escalate") return createEscalationCard(db, input);
  if (action === "wait") return executeWaitBackoff(db, input);

  try {
    if (action === "continue") {
      const outcome = await continueCheckpointRun(db, {
        companyId: input.run.companyId,
        runId: input.run.id,
        steps: input.steps,
        now: input.now,
      });
      if (outcome.shouldSync) {
        await syncWorkflowRunState(db, input.run.id, "workflow_reconciler");
      }
      return {
        executed: !outcome.idempotent,
        action: "continue",
        outcome: outcome.idempotent ? "idempotent" : "reopened",
      };
    }

    const rerun = await rerunCheckpointStep(db, {
      companyId: input.run.companyId,
      runId: input.run.id,
      stepRunId: input.stepRun.id,
      stepId: input.stepRun.stepId,
      steps: input.steps,
      now: input.now,
    });
    if (!rerun) return { executed: false, action: "skipped", outcome: "step_not_found" };
    if (!rerun.idempotent) {
      await syncWorkflowRunState(db, input.run.id, "workflow_reconciler");
    }
    return {
      executed: !rerun.idempotent,
      action: "rerun_step",
      outcome: rerun.idempotent ? "idempotent" : "reopened",
    };
  } catch (err) {
    if (isConflictFenceError(err)) {
      return { executed: false, action: "skipped", outcome: "mission_or_run_fenced" };
    }
    return createEscalationCard(
      db,
      input,
      `${input.verdict.reason} (executor failed closed: ${err instanceof Error ? err.message : String(err)})`,
    );
  }
}
