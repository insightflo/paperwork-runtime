// server/src/services/missions/tool-step-failure.ts
//
// [파일 목적] workflow tool-step 실패 분류 로직. step/stepRun 증거에서 실패 className과
//   retry policy를 결정한다. missions.ts mega-file 회피를 위해 분리(self-contained).
// [주요 흐름] toolStepFailureEvidence(증거 수집) → classifyToolStepFailure(정규식 기반 분류).
// [외부 연결] consumer: missions.ts(ensureToolStepFailureRecoveryIssue). utils helpers + WorkflowStep + workflowStepRuns 의존.
// [수정시 주의] 새 실패 클래스/정책 추가 시 ToolStepFailureClass·ToolStepRetryPolicy union과 분기 동기화.
import { workflowStepRuns } from "@paperwork/db";
import type { WorkflowStep } from "../workflow/dag-engine.js";
import { normalizeWorkflowRetryPolicy } from "../workflow/retry-policy.js";
import { asStringArray, asTrimmedString, isRecord } from "./utils.js";
import { readToolStepProducerFailure, type ToolStepProducerFailure } from "./tool-step-producer-failure.js";

export type ToolStepFailureClass = "missing_file" | "permission_denied" | "tool_grant_missing" | "unsupported_step" | "auth_missing"
  | "rate_limit" | "timeout" | "parse_error" | "dispatch_failure" | "transient_or_external" | "input_contract" | "tool_bug_or_unknown" | "side_effect_risk";

export type ToolStepRetryPolicy = "do_not_retry_until_config_fixed" | "do_not_retry_until_auth_configured" | "retry_with_bounded_backoff"
  | "manual_owner_decision_required" | "owner_human_action_required" | "fix_input_contract_before_retry" | "inspect_tool_logs_before_retry";

export type ToolStepFailureClassification = {
  className: ToolStepFailureClass;
  retryPolicy: ToolStepRetryPolicy;
  rationale: string;
  requiredAction: string;
  evidence: string[];
  missingToolName?: string;
  missingAgentName?: string;
  /** Structured result of the deterministic safety decision; prose rationale remains display-only. */
  autoRetryEligible?: boolean;
  /** Internal provenance marker: true only when a validated versioned producer failure decided the class. */
  typedEvidence?: boolean;
};

export const TOOL_STEP_FAILURE_AUTO_RETRY_MAX = 2;

export function toolStepFailureAutoRetryMaxRetries(step: WorkflowStep | Record<string, unknown> | null | undefined): number {
  const raw = step && isRecord(step) && typeof step.maxRetries === "number" && Number.isFinite(step.maxRetries)
    ? Math.floor(step.maxRetries)
    : undefined;
  return raw !== undefined && raw >= 0 ? Math.min(raw, TOOL_STEP_FAILURE_AUTO_RETRY_MAX) : TOOL_STEP_FAILURE_AUTO_RETRY_MAX;
}

export function isToolStepFailureAutoRetryable(classification: ToolStepFailureClassification): boolean {
  return classification.autoRetryEligible === true
    && classification.retryPolicy === "retry_with_bounded_backoff"
    && ["dispatch_failure", "transient_or_external", "rate_limit", "timeout"].includes(classification.className);
}

export function getWorkflowStepToolNames(step: WorkflowStep | Record<string, unknown> | null | undefined): string[] {
  if (!step || !isRecord(step)) return [];
  const toolNames = [
    ...asStringArray(step.toolNames),
    ...asStringArray(step.tools),
  ];
  const singleToolName = asTrimmedString(step.toolName);
  if (singleToolName) toolNames.push(singleToolName);
  return Array.from(new Set(toolNames));
}

export function isIssueLessToolWorkflowStep(step: WorkflowStep | Record<string, unknown> | null | undefined, issueId: string | null): boolean {
  if (issueId) return false;
  if (!step || !isRecord(step)) return false;
  const type = asTrimmedString(step.type)?.toLowerCase();
  if (type === "tool") return true;
  return getWorkflowStepToolNames(step).length > 0 && !asTrimmedString(step.agentId);
}

export function toolStepFailureEvidence(stepRun: typeof workflowStepRuns.$inferSelect): string[] {
  const metadata = isRecord(stepRun.metadata) ? stepRun.metadata : {};
  const toolResult = isRecord(metadata.toolResult) ? metadata.toolResult : {};
  const toolInvocation = isRecord(metadata.toolInvocation) ? metadata.toolInvocation : {};
  // [오너 진단 키] 실제 디스패치된 도구 인자. 빈 {}도 명시적으로 노출한다 —
  // 2026-08-27 scheduled-evening-mission 2 사고: 인자 없는 호출이 원인이었으나 오너 카드에 안 보여
  // “생산자 문제”로 오진단. 인자 가시성이 원인 좁히기의 출발점.
  const invocationArgsRecorded = Object.prototype.hasOwnProperty.call(toolInvocation, "args");
  const values = [
    ["retryCount", stepRun.retryCount > 0 ? stepRun.retryCount : undefined],
    ["retryAttemptCount", Array.isArray(metadata.workflowRetryAttempts) ? metadata.workflowRetryAttempts.length : undefined],
    ["workflowRetryExhaustion", isRecord(metadata.workflowRetryExhaustion) ? JSON.stringify(metadata.workflowRetryExhaustion) : undefined],
    ["exitCode", toolResult.exitCode],
    ["error", toolResult.error],
    ["stderr", toolResult.stderr],
    ["stdout", toolResult.stdout],
    ["toolName", toolResult.toolName],
    ["toolInvocationArgs", invocationArgsRecorded ? (JSON.stringify(toolInvocation.args) ?? undefined) : undefined],
    ["dispatchError", toolInvocation.dispatchError],
    ["lastDispatchErrorSummary", stepRun.lastDispatchErrorSummary],
  ];
  return values
    .map(([key, value]) => {
      const text = typeof value === "string" ? value.trim() : value == null ? "" : String(value);
      if (!text) return null;
      return `${key}: ${text.slice(0, 2000)}`;
    })
    .filter((value): value is string => Boolean(value));
}


const typedFailureDisplayCause: Partial<Record<ToolStepFailureClass, string>> = {
  timeout: "execution or provider timeout",
  rate_limit: "provider or upstream rate limit",
  transient_or_external: "transient network or external dependency failure",
  dispatch_failure: "dispatch or delivery failure",
  missing_file: "missing file",
  permission_denied: "permission denied",
  tool_grant_missing: "required tool grant is absent",
  auth_missing: "required credential or auth is missing",
  parse_error: "machine output parse error",
  input_contract: "input contract violation",
  side_effect_risk: "side-effect safety risk",
  unsupported_step: "unsupported or misconfigured step",
};

const typedFailureRequiredAction: Partial<Record<ToolStepFailureClass, string>> = {
  tool_grant_missing: "Do not auto-grant. A human operator must grant the tool or reassign/repair the workflow before retrying.",
  missing_file: "Restore or correct the required file path before retrying.",
  permission_denied: "Repair filesystem or upstream permissions before retrying.",
  auth_missing: "Configure the missing credential before retrying.",
  parse_error: "Repair the producer output contract before retrying.",
  input_contract: "Verify the failing input or target URL from recorded evidence; do not inspect or edit tool runtime code. If an unambiguous corrected input is verified, record restart_from_start and submit corrected metadata via POST /api/issues/{id}/owner-recovery/replacement; if uncertain or missing, ask the human operator via request_input.",
  unsupported_step: "Fix the workflow step definition before retrying.",
  side_effect_risk: "Require a human owner decision because side effects are not proven idempotent.",
};

function typedFailureClassification(failure: ToolStepProducerFailure, evidence: string[]): ToolStepFailureClassification {
  const transient = failure.retryability === "transient";
  const className: ToolStepFailureClass = failure.code === "timeout" ? "timeout"
    : failure.code === "rate_limit" ? "rate_limit"
    : failure.code === "network_transient" || failure.code === "external_unavailable" ? "transient_or_external"
    : failure.code === "dispatch_transient" || failure.code === "dispatch_permanent" ? "dispatch_failure"
    : failure.code === "tool_bug" ? "tool_bug_or_unknown"
    : failure.code;
  const retryPolicy: ToolStepRetryPolicy = !transient
    ? className === "auth_missing" ? "do_not_retry_until_auth_configured"
      : className === "missing_file" || className === "permission_denied" || className === "unsupported_step" ? "do_not_retry_until_config_fixed"
      : className === "tool_grant_missing" ? "owner_human_action_required"
      : className === "side_effect_risk" ? "manual_owner_decision_required"
      : className === "parse_error" || className === "input_contract" ? "fix_input_contract_before_retry"
      : "inspect_tool_logs_before_retry"
    : "retry_with_bounded_backoff";
  return {
    className,
    retryPolicy,
    rationale: `${typedFailureDisplayCause[className] ?? "producer-reported failure"}; proven by validated schemaVersion 1 producer failure code (${failure.code}) as ${failure.retryability}.`,
    requiredAction: transient
      ? "Use only the bounded deterministic retry path; inspect durable side-effect evidence before any manual retry."
      : `${typedFailureRequiredAction[className] ?? "Repair the typed permanent cause before retrying."} stdout/stderr text cannot change this decision.`,
    evidence,
    autoRetryEligible: transient,
    typedEvidence: true,
  };
}

export function classifyToolStepFailure(
  step: WorkflowStep | Record<string, unknown> | null | undefined,
  stepRun: typeof workflowStepRuns.$inferSelect,
): ToolStepFailureClassification {
  const evidence = toolStepFailureEvidence(stepRun);
  const metadata = isRecord(stepRun.metadata) ? stepRun.metadata : {};
  const toolInvocation = isRecord(metadata.toolInvocation) ? metadata.toolInvocation : {};
  const toolResult = isRecord(metadata.toolResult) ? metadata.toolResult : null;
  const toolNames = getWorkflowStepToolNames(step);
  const stepType = step && isRecord(step) ? asTrimmedString(step.type)?.toLowerCase() : undefined;
  const supportedDeclaredType = stepType === undefined || stepType === "" || stepType === "agent" || stepType === "tool";
  if (!step || !isRecord(step) || !supportedDeclaredType || (stepType === "tool" && toolNames.length === 0)) {
    return {
      className: "unsupported_step",
      retryPolicy: "do_not_retry_until_config_fixed",
      rationale: "The workflow step definition is missing or is not an executable agent/tool step configuration.",
      requiredAction: "Fix the workflow step type and declare at least one executable tool before retrying or resuming the workflow.",
      evidence,
      typedEvidence: true,
    };
  }

  const typedFailure = readToolStepProducerFailure(toolResult?.failure)
    ?? readToolStepProducerFailure(toolInvocation.dispatchFailure);
  if (typedFailure) {
    const classification = typedFailureClassification(typedFailure, evidence);
    if (classification.className === "tool_grant_missing") {
      classification.missingToolName = asTrimmedString(toolInvocation.toolName) ?? asTrimmedString(toolResult?.toolName) ?? toolNames[0];
      classification.missingAgentName = asTrimmedString(step.agentName) ?? asTrimmedString(step.agentId) ?? undefined;
    }
    return classification;
  }

  const dispatchError = asTrimmedString(toolInvocation.dispatchError) ?? (!toolResult ? asTrimmedString(stepRun.lastDispatchErrorSummary) : undefined);
  if (dispatchError) {
    return {
      className: "dispatch_failure",
      retryPolicy: "inspect_tool_logs_before_retry",
      rationale: "The step failed before a durable tool result, but no validated transient producer failure code authorizes another execution.",
      requiredAction: "Inspect dispatch/orphan diagnostics and repair the runtime or record a versioned producer failure code; do not auto-retry an unrecognized fault.",
      evidence,
    };
  }

  return {
    className: "tool_bug_or_unknown",
    retryPolicy: "inspect_tool_logs_before_retry",
    rationale: "The failed tool step has durable output diagnostics but no validated typed failure code that proves a safe retry path.",
    requiredAction: "Inspect tool runtime logs; if the tool implementation failed, fix it or emit a versioned typed failure before resuming the mission.",
    evidence,
  };
}

export type ToolStepRetryEligibilityDecision = {
  classification: ToolStepFailureClassification;
  automaticRetry: boolean;
  configuredRetryAllowed: boolean;
  stepTypeSupported: boolean;
  retryCeiling: number;
  retryExhausted: boolean;
  deferRecoveryCard: boolean;
};

export function decideToolStepRetryEligibility(
  step: WorkflowStep | Record<string, unknown> | null | undefined,
  stepRun: typeof workflowStepRuns.$inferSelect,
): ToolStepRetryEligibilityDecision {
  const classification = classifyToolStepFailure(step, stepRun);
  const automaticRetry = isToolStepFailureAutoRetryable(classification);
  const hardNonRetryable = classification.className === "unsupported_step"
    || (classification.className === "tool_grant_missing" && classification.typedEvidence === true);
  // Configured retry is still an execution decision: only validated transient producer evidence may unlock it.
  const configuredRetryAllowed = !hardNonRetryable && classification.autoRetryEligible === true;
  const configuredPolicy = normalizeWorkflowRetryPolicy(step ?? {});
  const retryCeiling = automaticRetry ? toolStepFailureAutoRetryMaxRetries(step)
    : configuredRetryAllowed && configuredPolicy.enabled ? configuredPolicy.maxRetries : 0;
  const metadata = isRecord(stepRun.metadata) ? stepRun.metadata : {};
  const exhaustion = isRecord(metadata.workflowRetryExhaustion) ? metadata.workflowRetryExhaustion : null;
  const markerExhausted = exhaustion !== null && retryCeiling > 0
    && typeof exhaustion.maxRetries === "number" && exhaustion.maxRetries === retryCeiling
    && typeof exhaustion.attempts === "number" && exhaustion.attempts > retryCeiling;
  const retryExhausted = retryCeiling > 0 && (stepRun.retryCount >= retryCeiling || markerExhausted);
  return {
    classification,
    automaticRetry,
    configuredRetryAllowed,
    stepTypeSupported: classification.className !== "unsupported_step",
    retryCeiling,
    retryExhausted,
    deferRecoveryCard: retryCeiling > 0 && !retryExhausted,
  };
}
