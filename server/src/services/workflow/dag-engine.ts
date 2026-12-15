/**
 * DAG Engine public compatibility barrel.
 *
 * The orchestration implementation lives in focused sibling modules; this file
 * preserves the historical `./dag-engine.js` import surface for callers.
 */

export { wakeExistingWorkflowStepIssue } from "./workflow-step-wake.js";
export { getWorkflowToolReferenceNames } from "./tool-references.js";
export { validateDag } from "./dag-validation.js";
export {
  buildWorkflowExecutionSteps,
  getWorkflowLaunchSteps,
  isDynamicOwnerPlanWorkflowDefinition,
  normalizeWorkflowStepsForExecution,
  type WorkflowDefinitionExecutionInput,
} from "./execution-steps.js";
export { loadWorkflowExecutionContext } from "./workflow-execution-context.js";
export { cancelWorkflowRunWithCleanup } from "./workflow-cancellation.js";
export {
  setWorkflowToolStepExecutor,
  setWorkflowToolStepReadinessChecker,
  assertWorkflowToolStepsReady,
} from "./workflow-tool-executor-registry.js";
export {
  getWorkflowExecutionResultSnapshot,
  syncWorkflowRunState,
  syncWorkflowRunStateWithOutcome,
  type WorkflowSyncOutcome,
} from "./workflow-run-sync-core.js";
export { syncWorkflowRunForIssue } from "./recovered-step-run-continuation.js";
export { markRetryDispatching } from "./retry-dispatch-state.js";
export type {
  WorkflowStep,
  WorkflowExecutionMode,
  WorkflowStepExecutionControls,
  WorkflowToolStepExecutionRequest,
  WorkflowToolStepExecutionResult,
  WorkflowToolStepExecutor,
  WorkflowToolStepReadiness,
  WorkflowToolStepReadinessChecker,
  WorkflowToolStepQueueDispatchResult,
  WorkflowExecutionContext,
} from "./dag-engine-types.js";
export {
  reconcileOrphanedWorkflowToolStepClaims,
  processQueuedWorkflowToolStepRuns,
  completeWorkflowToolStepFromResult,
} from "./dag-engine-tool-queue.js";
export {
  bindRetainedWorkflowTool,
  finalizeRetainedWorkflowTool,
  releaseRetainedWorkflowToolUnsent,
  retryIssueLessToolWorkflowStep,
} from "./dag-engine-retained-tool.js";
export {
  executeWorkflowRun,
  executeWorkflowRunWithStartOutcome,
  type WorkflowRunExecutionOutcome,
} from "./workflow-run-execution.js";

// NOTE: stuck-run 정리(reconcile)는 services/workflow/reconciler.ts 의
// createNativeWorkflowReconciler + reconcileWorkflow 로 이관했다. 과거 이 파일에
// 있던 reconcileWorkflowRuns(및 engine.ts 의 reconcile() 래퍼)는 호출부가 없는
// dead code 였고, 그 빈약 구현(run 상태만 failed 로 바꾸고 pending step / orphan
// step 은 처리하지 않음) 대신 reconciler.ts 의 더 완전한 구현을 주기 구동한다.
