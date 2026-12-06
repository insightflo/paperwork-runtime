export const TRUNCATED_OUTPUT_ERROR_CODES = new Set([
  "output_length_exceeded",
  "pi_noop_stdin_eof",
]);

export interface RunAutoCompleteEligibility {
  allowed: boolean;
  reason?: "truncated_output_length" | "empty_noop_run";
}

/**
 * Evaluates structured run metadata to block auto-completion for truncated or
 * zero-work runs (fail-closed on structured fields; legacy null/untyped runs pass).
 */
export function evaluateRunAutoCompleteEligibility(run: {
  status: string;
  errorCode?: string | null;
  resultJson?: Record<string, unknown> | null;
  stdoutExcerpt?: string | null;
}): RunAutoCompleteEligibility {
  const errorCode = typeof run.errorCode === "string" ? run.errorCode.trim().toLowerCase() : "";
  if (TRUNCATED_OUTPUT_ERROR_CODES.has(errorCode)) {
    return { allowed: false, reason: "truncated_output_length" };
  }
  const rj =
    run.resultJson && typeof run.resultJson === "object" && !Array.isArray(run.resultJson)
      ? run.resultJson
      : null;
  if (!rj) return { allowed: true };
  if (rj.truncated === true) {
    return { allowed: false, reason: "truncated_output_length" };
  }
  const rawStopReason =
    (typeof rj.stopReason === "string" && rj.stopReason.trim()) ||
    (typeof rj.stop_reason === "string" && rj.stop_reason.trim()) ||
    "";
  const stopReason = rawStopReason.toLowerCase();
  if (stopReason === "length" || stopReason === "max_tokens") {
    return { allowed: false, reason: "truncated_output_length" };
  }
  if (rj.toolCallCount === 0) {
    const summary =
      typeof rj.summary === "string"
        ? rj.summary
        : typeof rj.text === "string"
          ? rj.text
          : "";
    if (summary.replace(/[^\p{L}\p{N}]/gu, "").length === 0) {
      return { allowed: false, reason: "empty_noop_run" };
    }
  }
  return { allowed: true };
}

export function buildAutoCompleteBlockedActivityDetails(
  issueStatus: string,
  reason: string,
  errorCode?: string | null,
) {
  return {
    previousStatus: issueStatus,
    nextStatus: issueStatus,
    reason,
    ...(errorCode ? { errorCode } : {}),
  };
}
