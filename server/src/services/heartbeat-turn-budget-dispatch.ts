import fs from "node:fs/promises";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import path from "node:path";
import {
  readTurnBudgetContinuationCheckpoint,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY,
} from "@paperclipai/adapter-utils";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import { writeHeartbeatRunContextSnapshot } from "./heartbeat-queue-lifecycle.js";
import type { SessionHandoffArtifact } from "./session-handoff-artifact.js";
import {
  isTurnBudgetContinuationContext,
  TURN_BUDGET_CONTINUATION_ADMISSION_KEY,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
  TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE,
} from "./heartbeat-retry-context.js";

type RotationDecision = {
  rotate: boolean;
  reason?: string | null;
  handoffMarkdown?: string | null;
  handoffArtifact?: SessionHandoffArtifact | null;
} | null;

function hasValidSessionCompactionHandoff(decision: RotationDecision, checkpoint: string): boolean {
  return decision?.rotate === true
    && readNonEmptyString(decision.reason) !== null
    && readNonEmptyString(decision.handoffMarkdown) !== null
    && decision.handoffArtifact?.version === 1
    && decision.handoffArtifact.previousSessionId === checkpoint
    && decision.handoffArtifact.rotationReason === decision.reason;
}

function rotatedCheckpointViolation(context: Record<string, unknown>, effectiveExecutionAdapterType: string): string | null {
  const checkpoint = readTurnBudgetContinuationCheckpoint(context);
  if (!checkpoint) return "checkpoint_missing_or_changed";
  if (checkpoint.adapterType !== effectiveExecutionAdapterType) return "adapter_type_changed";
  const workspace = typeof context.paperclipWorkspace === "object" && context.paperclipWorkspace !== null
    ? context.paperclipWorkspace as Record<string, unknown>
    : null;
  const executionCwd = readNonEmptyString(workspace?.cwd);
  const checkpointCwd = readNonEmptyString(checkpoint.sessionParams?.cwd) ?? checkpoint.cwd;
  if (!executionCwd || (checkpointCwd && path.resolve(checkpointCwd) !== path.resolve(executionCwd))) {
    return "checkpoint_cwd_mismatch";
  }
  return null;
}

export async function enforceTurnBudgetContinuationAdmissionAtDispatch(input: {
  db: Db;
  run: typeof heartbeatRuns.$inferSelect;
  context: Record<string, unknown>;
  admittedCheckpointSessionId: string | null | undefined;
  actualCheckpointBeforeRotation: string | null | undefined;
  issueScopedRotation: RotationDecision;
  sessionCompaction: RotationDecision;
  effectiveExecutionAdapterType: string;
}): Promise<void> {
  const { context } = input;
  if (!isTurnBudgetContinuationContext(context)) return;
  const expectedCheckpoint = readNonEmptyString(input.admittedCheckpointSessionId) ?? readNonEmptyString(input.run.sessionIdBefore);
  const actualCheckpoint = readNonEmptyString(input.actualCheckpointBeforeRotation);
  let failureCode: string | null = null;
  let failureDetail: string | null = null;
  const sessionCompactionRotation = input.sessionCompaction?.rotate === true;
  if (!expectedCheckpoint || !actualCheckpoint || expectedCheckpoint !== actualCheckpoint) {
    failureCode = TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE;
    failureDetail = "checkpoint_missing_or_changed";
  } else if (input.issueScopedRotation?.rotate) {
    failureCode = TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE;
    failureDetail = input.issueScopedRotation.reason ?? null;
  } else if (sessionCompactionRotation) {
    const checkpointViolation = rotatedCheckpointViolation(context, input.effectiveExecutionAdapterType);
    if (checkpointViolation) {
      failureCode = TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE;
      failureDetail = checkpointViolation;
    } else if (!hasValidSessionCompactionHandoff(input.sessionCompaction, expectedCheckpoint)) {
      failureCode = TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE;
      failureDetail = "session_compaction_handoff_invalid";
    }
  } else if (input.effectiveExecutionAdapterType === "pi_local") {
    await fs.access(expectedCheckpoint).then(
      () => undefined,
      () => {
        failureCode = TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE;
        failureDetail = "checkpoint_unavailable";
      },
    );
  }
  if (!failureCode) {
    if (sessionCompactionRotation) {
      delete context[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY];
    }
    return;
  }

  context[TURN_BUDGET_CONTINUATION_ADMISSION_KEY] = {
    version: 1,
    outcome: "blocked",
    cause: failureCode,
    checkpoint: actualCheckpoint,
    rotationReason: failureCode === TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE ? failureDetail : null,
    detail: failureDetail,
    evaluatedAt: new Date().toISOString(),
  };
  await writeHeartbeatRunContextSnapshot(input.db, input.run.id, context);
  const failure = new Error(`turn budget continuation rejected: ${failureDetail ?? failureCode}`);
  (failure as Error & { code?: string }).code = failureCode;
  throw failure;
}

export function turnBudgetContinuationRuntimeViolation(input: {
  context: Record<string, unknown>;
  runtime: {
    sessionId: string | null;
    sessionParams: Record<string, unknown> | null;
  };
  cwd: string;
  effectiveExecutionAdapterType: string;
}): string | null {
  const checkpoint = readTurnBudgetContinuationCheckpoint(input.context);
  if (!checkpoint) return null;
  if (checkpoint.adapterType !== input.effectiveExecutionAdapterType) return "adapter_type_changed";
  const runtimeSessionId = readNonEmptyString(input.runtime.sessionParams?.sessionId) ?? readNonEmptyString(input.runtime.sessionId);
  if (!runtimeSessionId || runtimeSessionId !== checkpoint.sessionId) return "checkpoint_missing_or_changed";
  const checkpointCwd = readNonEmptyString(checkpoint.sessionParams?.cwd) ?? checkpoint.cwd;
  if (checkpointCwd && path.resolve(checkpointCwd) !== path.resolve(input.cwd)) return "checkpoint_cwd_mismatch";
  return null;
}

export function assertTurnBudgetContinuationRuntimeResume(input: Parameters<typeof turnBudgetContinuationRuntimeViolation>[0]): void {
  const violation = turnBudgetContinuationRuntimeViolation(input);
  if (!violation) return;
  throw Object.assign(
    new Error(`turn budget continuation rejected: ${violation}`),
    { code: TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE },
  );
}
