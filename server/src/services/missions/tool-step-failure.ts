// server/src/services/missions/tool-step-failure.ts
//
// [파일 목적] workflow tool-step 실패 분류 로직. step/stepRun 증거에서 실패 className과
//   retry policy를 결정한다. missions.ts mega-file 회피를 위해 분리(self-contained).
// [주요 흐름] toolStepFailureEvidence(증거 수집) → classifyToolStepFailure(정규식 기반 분류).
// [외부 연결] consumer: missions.ts(ensureToolStepFailureRecoveryIssue). utils helpers + WorkflowStep + workflowStepRuns 의존.
// [수정시 주의] 새 실패 클래스/정책 추가 시 ToolStepFailureClass·ToolStepRetryPolicy union과 분기 동기화.
import { workflowStepRuns } from "@paperclipai/db";
import type { WorkflowStep } from "../workflow/dag-engine.js";
import { normalizeWorkflowRetryPolicy } from "../workflow/retry-policy.js";
import { asStringArray, asTrimmedString, isRecord } from "./utils.js";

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
  // 2026-08-27 gazua-evening 2 사고: 인자 없는 호출이 원인이었으나 오너 카드에 안 보여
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

export function classifyToolStepFailure(
  step: WorkflowStep | Record<string, unknown> | null | undefined,
  stepRun: typeof workflowStepRuns.$inferSelect,
): ToolStepFailureClassification {
  const evidence = toolStepFailureEvidence(stepRun);
  const evidenceText = evidence.join("\n");
  const runtimeText = evidenceText.toLowerCase();
  const metadata = isRecord(stepRun.metadata) ? stepRun.metadata : {};
  const toolInvocation = isRecord(metadata.toolInvocation) ? metadata.toolInvocation : {};
  const toolNames = getWorkflowStepToolNames(step);
  const stepAgentName = step && isRecord(step)
    ? asTrimmedString(step.agentName) ?? asTrimmedString(step.agentId) ?? asTrimmedString(step.assigneeAgentId)
    : undefined;
  const stepText = [
    step && isRecord(step) ? asTrimmedString(step.id) : null,
    step && isRecord(step) ? asTrimmedString(step.name) : null,
    step && isRecord(step) ? asTrimmedString(step.description) : null,
    ...toolNames,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const stepType = step && isRecord(step) ? asTrimmedString(step.type)?.toLowerCase() : undefined;
  const supportedDeclaredType = stepType === undefined || stepType === "" || stepType === "agent" || stepType === "tool";
  if (!step || !isRecord(step) || !supportedDeclaredType || (stepType === "tool" && toolNames.length === 0)) {
    return {
      className: "unsupported_step",
      retryPolicy: "do_not_retry_until_config_fixed",
      rationale: "The workflow step definition is missing or is not an executable agent/tool step configuration.",
      requiredAction: "Fix the workflow step type and declare at least one executable tool before retrying or resuming the workflow.",
      evidence,
    };
  }

  if (/((?:workflow tool|tool|agent)[^\n]*not granted|not granted[^\n]*(?:workflow tool|tool|agent)|not allowed for this agent run|missing from allowed tools|absent from allowed tools|not in (?:the )?allowed tools)/i.test(runtimeText)) {
    const quotedTool = evidenceText.match(/(?:workflow tool|tool)\s+"([^"]+)"/i)?.[1];
    const quotedAgent = evidenceText.match(/agent\s+"([^"]+)"/i)?.[1];
    const missingToolName = quotedTool ?? toolNames[0];
    const missingAgentName = quotedAgent ?? stepAgentName;
    const toolLabel = missingToolName ?? "the referenced workflow tool";
    const agentLabel = missingAgentName ?? "the executing agent";
    return {
      className: "tool_grant_missing",
      retryPolicy: "owner_human_action_required",
      rationale: `The captured runtime output shows that ${agentLabel} is missing permission to use ${toolLabel}.`,
      requiredAction: `Do not auto-grant or retry. A human must grant workflow tool "${toolLabel}" to agent "${agentLabel}" (or correct the step's declared tool/agent) before recovery is resubmitted.`,
      evidence,
      ...(missingToolName ? { missingToolName } : {}),
      ...(missingAgentName ? { missingAgentName } : {}),
    };
  }

  if (/(enoent|no such file or directory|can't open file|cannot find module|module not found)/i.test(runtimeText)) {
    return {
      className: "missing_file",
      retryPolicy: "do_not_retry_until_config_fixed",
      rationale: "The captured runtime output shows a missing file/module/path, so repeating the same command cannot recover it.",
      requiredAction: "Fix the command, cwd, tool registration, dependency install, or source path first; then verify the tool directly before resuming the workflow.",
      evidence,
    };
  }
  if (/(permission denied|eacces|operation not permitted|not executable)/i.test(runtimeText)) {
    return {
      className: "permission_denied",
      retryPolicy: "do_not_retry_until_config_fixed",
      rationale: "The captured runtime output shows a local permission/executable problem.",
      requiredAction: "Fix file permissions, executable bits, sandbox access, or credential file access before retrying.",
      evidence,
    };
  }
  if (/(unauthorized|forbidden|authentication|auth|api key|token|credential|401|403)/i.test(runtimeText)) {
    return {
      className: "auth_missing",
      retryPolicy: "do_not_retry_until_auth_configured",
      rationale: "The captured runtime output points at missing or rejected credentials.",
      requiredAction: "Configure or refresh the required credentials/secrets, then run a narrow credential check before retrying.",
      evidence,
    };
  }
  if (/\b(send|telegram|slack|email|publish|upload|post|deploy|write|mutat|trade|order)\b/.test(stepText)) {
    return {
      className: "side_effect_risk",
      retryPolicy: "manual_owner_decision_required",
      rationale: "The tool name or description suggests an external side effect, so retry can duplicate delivery or mutation.",
      requiredAction: "Inspect tool logs and side-effect evidence first; require an explicit owner decision before retrying.",
      evidence,
    };
  }

  const toolResult = isRecord(metadata.toolResult) ? metadata.toolResult : null;
  const dispatchError = asTrimmedString(toolInvocation.dispatchError) ?? (!toolResult ? asTrimmedString(stepRun.lastDispatchErrorSummary) : undefined);
  const permanentDispatchFault = dispatchError ? /(executor is not configured|tools are unavailable|unsupported adapter|no command configured|is not installed|tool registry plugin|artifact_contract_required|workproduct_selector_[a-z0-9_]+|claim orphaned)/i.test(dispatchError) : false;
  if (dispatchError && permanentDispatchFault) {
    return {
      className: "dispatch_failure", retryPolicy: "inspect_tool_logs_before_retry", evidence,
      rationale: "The dispatch path hit a permanent configuration, contract, or orphaned-claim fault rather than a transient execution timeout.",
      requiredAction: "Inspect and repair the dispatch/runtime configuration or use the official rerun path; do not auto-retry the same fault.",
    };
  }
  if (/(rate limit|too many requests|http 429|\b429\b|quota exceeded)/i.test(runtimeText)) {
    return {
      className: "rate_limit",
      retryPolicy: "retry_with_bounded_backoff",
      rationale: "The captured runtime output shows provider throttling.",
      requiredAction: "Retry only with bounded backoff after confirming provider limits and avoiding duplicate side effects.",
      evidence,
      autoRetryEligible: true,
    };
  }
  if (/(timed out|timeout|etimedout|deadline exceeded|socket hang up)/i.test(runtimeText)) {
    return {
      className: "timeout",
      retryPolicy: "retry_with_bounded_backoff",
      rationale: "The captured runtime output shows an execution or provider timeout.",
      requiredAction: "Check whether partial side effects occurred, then retry with bounded backoff only if the step is idempotent or safe.",
      evidence,
      autoRetryEligible: true,
    };
  }
  if (/(syntaxerror|json\.parse|unexpected token|invalid json|parse error|bad control character)/i.test(runtimeText)) {
    return {
      className: "parse_error",
      retryPolicy: "fix_input_contract_before_retry",
      rationale: "The captured runtime output shows parsing or serialization failure.",
      requiredAction: "Fix the malformed input/output contract or parser expectation before retrying.",
      evidence,
    };
  }

  if (dispatchError) {
    return {
      className: "dispatch_failure",
      retryPolicy: "retry_with_bounded_backoff",
      rationale: "The step failed in the dispatch path before a durable tool result was recorded.",
      requiredAction: "Use the bounded deterministic retry already recorded for this step; if attempts are exhausted, inspect the dispatch/runtime infrastructure before owner recovery.",
      evidence,
      autoRetryEligible: true,
    };
  }

  if (/\b(schema|contract|input|argument|arg|payload|validation|required|missing)\b/.test(stepText)) {
    return {
      className: "input_contract",
      retryPolicy: "fix_input_contract_before_retry",
      rationale: "The step metadata points at a likely input or payload contract failure.",
      requiredAction: "Repair the upstream input contract or workflow step arguments before resuming the failed step.",
      evidence,
    };
  }
  if (/\b(fetch|collect|crawl|scrape|scan|search|api|http|network|timeout|rate|external)\b/.test(stepText)) {
    const externalRuntimeSignal = /(econnreset|econnrefused|enotfound|eai_again|fetch failed|network error|bad gateway|\b502\b|\b503\b|\b504\b|service unavailable|upstream|temporarily unavailable)/i.test(runtimeText);
    return {
      className: "transient_or_external",
      retryPolicy: "retry_with_bounded_backoff",
      rationale: "The step appears to depend on external collection or network access.",
      requiredAction: "Check provider availability/rate limits and retry only with bounded backoff when the external condition is clear.",
      evidence,
      autoRetryEligible: externalRuntimeSignal,
    };
  }
  return {
    className: "tool_bug_or_unknown",
    retryPolicy: "inspect_tool_logs_before_retry",
    rationale: "The failed tool step has no linked issue and no persisted error detail that proves a safe retry path.",
    requiredAction: "Inspect tool runtime logs; if the tool implementation failed, create/fix the tool bug before resuming the mission.",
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
  const hardNonRetryable = classification.className === "tool_grant_missing" || classification.className === "unsupported_step";
  const configuredRetryAllowed = !hardNonRetryable;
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
