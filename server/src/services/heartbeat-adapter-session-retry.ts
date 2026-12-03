import {
  readTurnBudgetContinuationCheckpoint,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
  type AdapterExecutionResult,
} from "@paperclipai/adapter-utils";
import { instructionInjectionRequiresSameSession } from "@paperclipai/adapter-utils/instructions";

export const UNKNOWN_SESSION_ERROR_CODE = "unknown_session" as const;

export type UnknownSessionRetryDecision =
  | {
      readonly action: "none";
      readonly result: AdapterExecutionResult;
    }
  | {
      readonly action: "fail_closed";
      readonly reason:
        | "turn_budget_continuation_checkpoint_invalid"
        | "instruction_injection_requires_same_session"
        | "fresh_retry_already_attempted";
      readonly result: AdapterExecutionResult;
    }
  | {
      readonly action: "retry_fresh_session";
      readonly clearedSessionId: string;
    };

export function hasTurnBudgetContinuationCheckpoint(
  context: Record<string, unknown> | null | undefined,
): boolean {
  return readTurnBudgetContinuationCheckpoint(context) !== null;
}

export function isUnknownSessionFailureResult(result: AdapterExecutionResult): boolean {
  return !result.timedOut && result.errorCode === UNKNOWN_SESSION_ERROR_CODE;
}

function buildTurnBudgetContinuationUnknownSessionResult(
  base: AdapterExecutionResult,
  input: { sessionId: string; cwd: string },
): AdapterExecutionResult {
  const checkpointSessionId = base.sessionId ?? input.sessionId;
  return {
    ...base,
    errorMessage: "turn budget continuation checkpoint invalid: unknown_session",
    errorCode: TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
    sessionId: checkpointSessionId,
    sessionParams: base.sessionParams ?? { sessionId: checkpointSessionId, cwd: input.cwd },
    sessionDisplayId: base.sessionDisplayId ?? checkpointSessionId,
    // P0-31 fail-closed invariant: never clear or rotate the checkpoint session.
    clearSession: false,
  };
}

/**
 * Evaluate whether an adapter `unknown_session` failure may retry once with a fresh
 * session or must fail closed (`P0-31` continuation checkpoint or compact instruction injection).
 */
export function evaluateUnknownSessionRetryPolicy(input: {
  context: Record<string, unknown>;
  result: AdapterExecutionResult;
  resumedSessionId: string | null;
  cwd: string;
  freshRetryAttempted?: boolean;
}): UnknownSessionRetryDecision {
  if (!input.resumedSessionId || !isUnknownSessionFailureResult(input.result)) {
    return { action: "none", result: input.result };
  }

  if (hasTurnBudgetContinuationCheckpoint(input.context)) {
    return {
      action: "fail_closed",
      reason: "turn_budget_continuation_checkpoint_invalid",
      result: buildTurnBudgetContinuationUnknownSessionResult(input.result, {
        sessionId: input.resumedSessionId,
        cwd: input.cwd,
      }),
    };
  }

  if (instructionInjectionRequiresSameSession(input.context)) {
    return {
      action: "fail_closed",
      reason: "instruction_injection_requires_same_session",
      result: { ...input.result, clearSession: true },
    };
  }

  if (input.freshRetryAttempted) {
    return {
      action: "fail_closed",
      reason: "fresh_retry_already_attempted",
      result: { ...input.result, clearSession: true },
    };
  }

  return {
    action: "retry_fresh_session",
    clearedSessionId: input.resumedSessionId,
  };
}

/**
 * Execute an adapter invocation with at most one fresh-session retry when the
 * initial resumed session fails with typed `unknown_session`.
 */
export async function executeWithUnknownSessionFreshRetry(input: {
  context: Record<string, unknown>;
  initialResumedSessionId: string | null;
  cwd: string;
  runAttempt: (opts: { forceFreshSession: boolean }) => Promise<AdapterExecutionResult>;
  onRetryLog?: (message: string) => void | Promise<void>;
}): Promise<{
  result: AdapterExecutionResult;
  retriedFreshSession: boolean;
  policyReason: string | null;
}> {
  const firstResult = await input.runAttempt({ forceFreshSession: false });
  const decision = evaluateUnknownSessionRetryPolicy({
    context: input.context,
    result: firstResult,
    resumedSessionId: input.initialResumedSessionId,
    cwd: input.cwd,
    freshRetryAttempted: false,
  });

  if (decision.action === "none") {
    return { result: decision.result, retriedFreshSession: false, policyReason: null };
  }
  if (decision.action === "fail_closed") {
    return {
      result: decision.result,
      retriedFreshSession: false,
      policyReason: decision.reason,
    };
  }

  await input.onRetryLog?.(
    `[paperclip] Session "${decision.clearedSessionId}" is unavailable; retrying once with a fresh session.\n`,
  );
  const retryResult = await input.runAttempt({ forceFreshSession: true });
  return {
    result: {
      ...retryResult,
      clearSession: retryResult.clearSession ?? !retryResult.sessionId,
    },
    retriedFreshSession: true,
    policyReason: "unknown_session_fresh_retry",
  };
}
