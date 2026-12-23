/**
 * Shared DAG workflow execution contracts.
 *
 * Type-only module extracted from dag-engine.ts; it has no runtime imports or exports.
 */

import type { workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import type { WorkflowConditionGroup, WorkflowStepContract } from "@paperwork/shared";
import type { DeferredBeforeStart } from "../runtime-execution-lifecycle.js";
import type { OriginalWorkflowAuthority } from "../plugin-tool-execution-receipt.js";
import type { ConditionalEdge } from "./control-flow/types.js";
import type { RetainedWorkflowUnsentReleaseResult } from "./retained-tool-unsent-release.js";

/**
 * Workflow step definition.
 */
export interface WorkflowStep {
  id: string;
  name: string;
  title?: string;
  agentId: string;
  agentName?: string;
  assigneeAgentId?: string;
  dependencies: string[]; // step IDs this step depends on
  dependsOn?: string[];
  description?: string;
  type?: string;
  /** workflow→workflow 자식 실행(n8n "Execute Workflow"). type==="workflow" 일 때 사용. */
  targetWorkflowId?: string;
  /** [descope D1] wait:true 만 허용 — 생략은 true 로 취급된다. false 는 정의/런타임 검증에서 거부된다. */
  wait?: boolean;
  /** 자식 run 입력(토큰 렌더 대상, 최대 20키). 미해결 토큰은 fail-closed. */
  inputs?: Record<string, string>;
  qaType?: string; deliveryVerification?: 'required'; capAcceptance?: 'blocked'; deliveryRole?: 'publication-verify';
  /** QA 리뷰 강도(light/standard/strict). 정책 렌더링은 workflow/qa-review-intensity.ts 가 담당한다. */
  reviewIntensity?: "light" | "standard" | "strict";
  toolName?: string;
  toolArgs?: unknown;
  tools?: string[];
  toolNames?: string[];
  sessionMode?: string;
  onFailure?: string;
  escalateTo?: string;
  maxRetries?: number;
  timeoutSeconds?: number;
  knowledgeBaseIds?: string[];
  triggerOn?: "normal" | "escalation" | string;
  /**
   * Dynamic owner-plan marker. In this mode the native workflow engine only
   * launches bootstrap/root planning steps; the owner plan creates concrete
   * mission child issues dynamically rather than the static DAG activating
   * every declared downstream step.
   */
  dynamicChildren?: boolean | string;
  ownerPlanBootstrapOnly?: boolean | string;
  bootstrapOnly?: boolean | string;
  executionMode?: "static_dag" | "dynamic_owner_plan" | string;
  workflowMode?: "static_dag" | "dynamic_owner_plan" | string;
  executionControls?: WorkflowStepExecutionControls;
  /**
   * 조건부/loop edge (control-flow). legacy `dependencies[]` 는 when:"success" 로 동작한다.
   * edge 평가는 control-flow/edge-condition, cycle 허용은 cycle-validator, loop 재발화는 loop-driver,
   * step 리셋은 step-reset 이 담당 — 여기선 데이터 모델만.
   */
  conditionalDependencies?: ConditionalEdge[];
  /**
   * Native control nodes. type:"if" 인 step 의 typed condition group(평가는 condition-evaluator),
   * type:"complete" 인 step 의 optional 사람-readable 완료 사유. 두 필드 모두 normalize spread 로 보존.
   */
  conditionGroup?: WorkflowConditionGroup;
  completionReason?: string;
  /**
   * 이 step이 파일 산출물을 생산하는지(compile-time 계약).
   * normalizeWorkflowStepsForExecution 이 명시 true/alias true만 true로 정규화한다.
   * true면 createWorkflowStepIssue 가 출력 디렉토리 + [ARTIFACT]: 등록 contract를 주입하고,
   * heartbeat missing-workProduct gate가 적용된다.
   */
  graphWorkProductRequired?: boolean;
  /**
   * 이 step이 adapter에게 tool auto-approve(예: hermes_local --yolo)를 요구하는지(compile-time 계약).
   * normalizeWorkflowStepsForExecution 이 명시 true(literal)만 true로 정규화한다(string/number/alias 거부).
   * true면 createWorkflowStepIssue 가 issue 의 assigneeAdapterOverrides.adapterConfig.autoApproveTools=true 를
   * 주입하고, heartbeat 가 이를 runtime adapter config 에 merge한다(Hermes 는 autoApproveTools→--yolo 매핑).
   */
  autoApproveTools?: boolean;
  graphRetryDelaySeconds?: number;
  graphRetryBackoff?: "fixed" | "linear" | "exponential";
  graphRetryJitter?: boolean;
  /**
   * 스텝 발주 계약 — 사전조건/사후조건/미정의동작(정의 시점 owner 작성).
   * normalizeWorkflowStepsForExecution 의 spread 로 보존되고, 발주 시 이슈 지침·실행카드·QA 루브릭에 전달된다.
   * 지침·검증 기준일 뿐 실행 통제 권위가 아니다(규칙 8).
   */
  contract?: WorkflowStepContract;
}

export type WorkflowExecutionMode = "static_dag" | "dynamic_owner_plan";

export interface WorkflowStepExecutionControls {
  concurrencyKey?: string;
  concurrencyLimit?: number;
  priority?: string;
  cacheEnabled?: boolean;
  cacheTtlSeconds?: number;
  deleteAfterUse?: boolean;
}




export type WorkflowToolStepExecutionRequest = {
  companyId: string;
  workflowRunId: string;
  workflowId: string;
  stepId: string;
  stepRunId: string;
  toolName: string;
  args: unknown;
  requestId: string;
  /** Current claimed generation for exact deferred-start scope matching. */
  executionGeneration: number;
  originalAuthority?: OriginalWorkflowAuthority;
  agentId?: string;
  agentName?: string;
};

export type WorkflowToolStepExecutionResult = {
  accepted?: boolean;
  duplicate?: boolean;
  deferredBeforeStart?: DeferredBeforeStart;
  retainedUnsentRelease?: RetainedWorkflowUnsentReleaseResult;
};


export type WorkflowToolStepExecutor = (
  request: WorkflowToolStepExecutionRequest,
) => Promise<WorkflowToolStepExecutionResult | void>;

export type WorkflowToolStepReadiness = {
  available: boolean;
  reason?: string;
};

export type WorkflowToolStepReadinessChecker = (input: {
  companyId: string;
  toolNames: string[];
}) => Promise<WorkflowToolStepReadiness>;

export type WorkflowToolStepQueueDispatchResult = {
  claimedCount: number;
  executedCount: number;
  failedCount: number;
  skippedCount: number;
};












export type WorkflowExecutionContext = {
  run: typeof workflowRuns.$inferSelect;
  definition: typeof workflowDefinitions.$inferSelect;
  steps: WorkflowStep[];
  stepRuns: (typeof workflowStepRuns.$inferSelect)[];
};
