export const ADAPTER_FALLBACK_ELIGIBLE_FAILURE_CLASSES = Object.freeze({
  process_lost: {
    eligible: true,
    recoveryOrder: "process_loss_retry_then_fallback",
    note: "infrastructure/process loss; preserve existing exactly-once process-loss retry first",
  },
  shutdown_interrupted: {
    eligible: true,
    recoveryOrder: "process_loss_retry_then_fallback",
    note: "graceful shutdown interruption uses the same retry budget as process_lost",
  },
  devin_local_routing_failed: {
    eligible: true,
    recoveryOrder: "routed_primary_fallback",
    note: "return to the original routed-from adapter; never re-enter devin_local routing",
  },
  execution_stale_timeout: {
    eligible: true,
    recoveryOrder: "fallback_directly",
    note: "adapter produced no real activity for the full stale window; do not spend another same-adapter process-loss retry",
  },
  adapter_failed: {
    eligible: true,
    recoveryOrder: "transient_retry_then_fallback",
    note: "subject to existing transient-duration/config-failure/fallback-run suppression gates",
  },
  output_length_exceeded: {
    eligible: true,
    recoveryOrder: "fallback_directly",
    note: "truncated length-limited output; fallback directly to the next configured target",
  },
} as const);

export const ADAPTER_FALLBACK_INELIGIBLE_FAILURE_CLASSES = Object.freeze({
  cancelled: "operator/user cancellation must never spawn paid successor work",
  budget_exceeded: "hard budget stop; fallback would bypass budget governance",
  turn_budget_exceeded: "single hit defers to session continuation when a valid checkpoint exists; promotes to fallback after 2 consecutive non-executable hits on the same issue and model",
  turn_budget_continuation_would_rotate: "strict continuation safety refusal",
  turn_budget_continuation_checkpoint_invalid: "strict continuation proof failure",
  no_progress_loop: "loop prevention must not be converted into fallback churn",
  per_call_time_fuse_exceeded: "typed fuse outcome does not start another paid run on a single hit; promotes only after 2 consecutive non-executable same-issue, same-model hits",
  qa_artifact_verdict_failed: "QA verdict/remediation semantics own the next step",
  manifest_broad_scan_blocked: "guardrail rejection is deterministic and not adapter-health evidence",
  stale_queued: "queue-admission failure is not adapter execution failure",
  issue_done_child_not_exited: "issue is already terminal; no successor needed",
} as const);

export const PER_CALL_TIME_FUSE_FALLBACK_THRESHOLD = 2;
export const CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD = 2;
export const CONSECUTIVE_NON_EXECUTABLE_FALLBACK_CODES = new Set([
  "turn_budget_exceeded",
  "per_call_time_fuse_exceeded",
  "adapter_failed",
  "output_length_exceeded",
] as const);
export type ConsecutiveNonExecutableFallbackCode =
  | "turn_budget_exceeded"
  | "per_call_time_fuse_exceeded"
  | "adapter_failed"
  | "output_length_exceeded";
export const EXECUTION_TARGET_CONTEXT_KEY = "paperclipExecutionTarget" as const;

export function isConsecutiveNonExecutableFailureCode(
  errorCode: string | null | undefined,
): errorCode is ConsecutiveNonExecutableFallbackCode {
  return typeof errorCode === "string"
    && CONSECUTIVE_NON_EXECUTABLE_FALLBACK_CODES.has(errorCode as ConsecutiveNonExecutableFallbackCode);
}

export type AdapterFallbackEligibilityContext = {
  readonly consecutivePerCallTimeFuseCount?: number;
  readonly consecutiveNonExecutableFailureCount?: number;
};

export type AdapterFallbackEligibleFailureClass = keyof typeof ADAPTER_FALLBACK_ELIGIBLE_FAILURE_CLASSES;
export type AdapterFallbackIneligibleFailureClass = keyof typeof ADAPTER_FALLBACK_INELIGIBLE_FAILURE_CLASSES;
export type AdapterFallbackPromotedFailureClass =
  | AdapterFallbackEligibleFailureClass
  | "per_call_time_fuse_exceeded"
  | "turn_budget_exceeded";

function normalizeEligibilityCount(raw: number | undefined): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : 0;
}

export function adapterFallbackEligibility(
  errorCode: string | null | undefined,
  context?: AdapterFallbackEligibilityContext,
):
  | { eligible: true; failureClass: AdapterFallbackPromotedFailureClass; recoveryOrder: string }
  | { eligible: false; reason: string } {
  if (!errorCode) return { eligible: false, reason: "missing_failure_class" };
  const nonExecCount = normalizeEligibilityCount(context?.consecutiveNonExecutableFailureCount);
  if (errorCode === "per_call_time_fuse_exceeded") {
    const count = Math.max(nonExecCount, normalizeEligibilityCount(context?.consecutivePerCallTimeFuseCount));
    if (count >= PER_CALL_TIME_FUSE_FALLBACK_THRESHOLD) {
      return {
        eligible: true,
        failureClass: "per_call_time_fuse_exceeded",
        recoveryOrder: "consecutive_fuse_fallback",
      };
    }
    return { eligible: false, reason: "ineligible_failure_class:per_call_time_fuse_exceeded" };
  }
  if (errorCode === "turn_budget_exceeded") {
    if (nonExecCount >= CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD) {
      return {
        eligible: true,
        failureClass: "turn_budget_exceeded",
        recoveryOrder: "consecutive_non_executable_fallback",
      };
    }
    return { eligible: false, reason: "ineligible_failure_class:turn_budget_exceeded" };
  }
  if (errorCode === "adapter_failed" && nonExecCount >= CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD) {
    return {
      eligible: true,
      failureClass: "adapter_failed",
      recoveryOrder: "consecutive_non_executable_fallback",
    };
  }
  if (errorCode === "output_length_exceeded" && nonExecCount >= CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD) {
    return {
      eligible: true,
      failureClass: "output_length_exceeded",
      recoveryOrder: "consecutive_non_executable_fallback",
    };
  }
  if (Object.hasOwn(ADAPTER_FALLBACK_INELIGIBLE_FAILURE_CLASSES, errorCode)) {
    return { eligible: false, reason: `ineligible_failure_class:${errorCode}` };
  }
  if (Object.hasOwn(ADAPTER_FALLBACK_ELIGIBLE_FAILURE_CLASSES, errorCode)) {
    const failureClass = errorCode as AdapterFallbackEligibleFailureClass;
    return {
      eligible: true,
      failureClass,
      recoveryOrder: ADAPTER_FALLBACK_ELIGIBLE_FAILURE_CLASSES[failureClass].recoveryOrder,
    };
  }
  return { eligible: false, reason: `unknown_failure_class:${errorCode}` };
}

export function isAdapterFallbackEligibleFailureClass(
  errorCode: string | null | undefined,
): errorCode is AdapterFallbackEligibleFailureClass {
  return adapterFallbackEligibility(errorCode).eligible;
}
