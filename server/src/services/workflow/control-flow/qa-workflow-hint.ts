type WakeWorkflowHint = {
  reason?: unknown;
  requestKind?: unknown;
  workflowRunId?: unknown;
  workflowStepRunId?: unknown;
  workflowExecutionGeneration?: number | null;
};

export function hasWorkflowExecutionHint(input: {
  workflowStepRunId?: unknown;
  workflowExecutionGeneration?: number | null;
  contextStepRunId?: unknown;
  contextRunId?: unknown;
  contextGeneration?: number | null;
  contextSource?: unknown;
  wake?: WakeWorkflowHint | null;
  wakeRef?: unknown;
}): boolean {
  const wake = input.wake ?? null;
  const inheritedCloseoutRetry = input.contextSource === "mission_supervision_closeout"
    && (wake?.reason === "process_lost_retry" || wake?.reason === "adapter_failed_retry" || wake?.reason === "adapter_fallback");
  const contextOnlyWake = wake !== null && wake.reason === wake.requestKind
    && (wake.reason === "mission_terminal_run_closeout" || wake.reason === "provider_403_retry" || inheritedCloseoutRetry);
  const contextOnly = contextOnlyWake
    && !input.workflowStepRunId && input.workflowExecutionGeneration == null
    && !input.contextStepRunId && input.contextGeneration == null
    && !wake.workflowStepRunId && wake.workflowExecutionGeneration == null
    && !input.wakeRef;
  const contextRunId = contextOnly ? null : input.contextRunId;
  const wakeRunId = contextOnly ? null : wake?.workflowRunId;
  return Boolean(input.workflowStepRunId || input.workflowExecutionGeneration !== null && input.workflowExecutionGeneration !== undefined
    || input.contextStepRunId || contextRunId || input.contextGeneration !== null && input.contextGeneration !== undefined
    || wakeRunId || wake?.workflowStepRunId
    || wake?.workflowExecutionGeneration !== null && wake?.workflowExecutionGeneration !== undefined
    || input.wakeRef);
}
