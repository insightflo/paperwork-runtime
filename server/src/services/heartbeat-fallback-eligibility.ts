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
} as const);

export const ADAPTER_FALLBACK_INELIGIBLE_FAILURE_CLASSES = Object.freeze({
  cancelled: "operator/user cancellation must never spawn paid successor work",
  budget_exceeded: "hard budget stop; fallback would bypass budget governance",
  turn_budget_exceeded: "session continuation owns recovery when a valid checkpoint exists; otherwise typed continuation blockers fail closed",
  turn_budget_continuation_would_rotate: "strict continuation safety refusal",
  turn_budget_continuation_checkpoint_invalid: "strict continuation proof failure",
  no_progress_loop: "loop prevention must not be converted into fallback churn",
  per_call_time_fuse_exceeded: "typed fuse outcome does not start another paid run on a single hit; promotes only after 2 consecutive same-issue, same-model hits",
  qa_artifact_verdict_failed: "QA verdict/remediation semantics own the next step",
  manifest_broad_scan_blocked: "guardrail rejection is deterministic and not adapter-health evidence",
  stale_queued: "queue-admission failure is not adapter execution failure",
  issue_done_child_not_exited: "issue is already terminal; no successor needed",
} as const);

export const PER_CALL_TIME_FUSE_FALLBACK_THRESHOLD = 2;
export const EXECUTION_TARGET_CONTEXT_KEY = "paperclipExecutionTarget" as const;

export type AdapterFallbackEligibilityContext = {
  readonly consecutivePerCallTimeFuseCount?: number;
};

export type AdapterFallbackEligibleFailureClass = keyof typeof ADAPTER_FALLBACK_ELIGIBLE_FAILURE_CLASSES;
export type AdapterFallbackIneligibleFailureClass = keyof typeof ADAPTER_FALLBACK_INELIGIBLE_FAILURE_CLASSES;
export type AdapterFallbackPromotedFailureClass =
  | AdapterFallbackEligibleFailureClass
  | "per_call_time_fuse_exceeded";

export function adapterFallbackEligibility(
  errorCode: string | null | undefined,
  context?: AdapterFallbackEligibilityContext,
):
  | { eligible: true; failureClass: AdapterFallbackPromotedFailureClass; recoveryOrder: string }
  | { eligible: false; reason: string } {
  if (!errorCode) return { eligible: false, reason: "missing_failure_class" };
  if (errorCode === "per_call_time_fuse_exceeded") {
    const rawCount = context?.consecutivePerCallTimeFuseCount;
    const count = typeof rawCount === "number" && Number.isFinite(rawCount) ? Math.floor(rawCount) : 0;
    if (count >= PER_CALL_TIME_FUSE_FALLBACK_THRESHOLD) {
      return {
        eligible: true,
        failureClass: "per_call_time_fuse_exceeded",
        recoveryOrder: "consecutive_fuse_fallback",
      };
    }
    return { eligible: false, reason: "ineligible_failure_class:per_call_time_fuse_exceeded" };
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
