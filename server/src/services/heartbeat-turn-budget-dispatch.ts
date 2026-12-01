import fs from "node:fs/promises";
import { eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import path from "node:path";
import { readTurnBudgetContinuationCheckpoint } from "@paperclipai/adapter-utils";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import {
  isTurnBudgetContinuationContext,
  TURN_BUDGET_CONTINUATION_ADMISSION_KEY,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
  TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE,
} from "./heartbeat-retry-context.js";

type RotationDecision = {
  rotate: boolean;
  reason?: string | null;
} | null;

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
  if (!expectedCheckpoint || !actualCheckpoint || expectedCheckpoint !== actualCheckpoint) {
    failureCode = TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE;
    failureDetail = "checkpoint_missing_or_changed";
  } else if (input.issueScopedRotation?.rotate || input.sessionCompaction?.rotate) {
    failureCode = TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE;
    failureDetail = input.issueScopedRotation?.rotate
      ? input.issueScopedRotation.reason ?? null
      : input.sessionCompaction?.reason ?? "session_rotation";
  } else if (input.effectiveExecutionAdapterType === "pi_local") {
    await fs.access(expectedCheckpoint).then(
      () => undefined,
      () => {
        failureCode = TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE;
        failureDetail = "checkpoint_unavailable";
      },
    );
  }
  if (!failureCode) return;

  context[TURN_BUDGET_CONTINUATION_ADMISSION_KEY] = {
    version: 1,
    outcome: "blocked",
    cause: failureCode,
    checkpoint: actualCheckpoint,
    rotationReason: failureCode === TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE ? failureDetail : null,
    detail: failureDetail,
    evaluatedAt: new Date().toISOString(),
  };
  await input.db.update(heartbeatRuns).set({ contextSnapshot: context, updatedAt: new Date() })
    .where(eq(heartbeatRuns.id, input.run.id));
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
