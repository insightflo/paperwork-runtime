import type { OperatorDecisionOption } from "@paperwork/shared/types/operator-decision";
import type { FailureContextCardOptionsResult } from "./human-card-options-contract.js";
import type { RecoveryCardStructuredOption } from "./terminal-recovery-card-options.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID } from "./workflow-restart-option.js";

export type EscalationFailureKind =
  | "upstream_5xx"
  | "upstream_timeout_rate_limit"
  | "qa_verification_mismatch"
  | "tool_runtime_error"
  | "execution_budget_exceeded"
  | "qa_artifact_contract_missing";

export type EscalationCardContext = {
  readonly failureKind: EscalationFailureKind;
  readonly titleSuffix: string;
  readonly symptomKo: string;
  readonly nextActionKo: string;
  readonly preferredOptionIds: readonly string[];
  readonly recommendationReason: string;
  readonly toolOrStepLabel: string | null;
};

// Require explicit HTTP/status prefix or English status text so Korean counts ("500건 처리 실패") never false-match.
const UPSTREAM_5XX_RE = /(?:\b(?:HTTP|status)\s*[:=/]?\s*50[0234]\b|\b50[0234]\s+(?:bad gateway|service unavailable|gateway timeout|internal server error)\b|(?:bad gateway|service unavailable|gateway timeout|internal server error|upstream[^\n]{0,30}5\d\d))/i;
const TIMEOUT_RATE_RE = /(?:\b(?:HTTP|status)\s*[:=/]?\s*429\b|\b429\s+(?:too many requests|rate[_ -]?limit|quota)\b|rate[_ -]?limit|too many requests|timed?[_ -]?out|ETIMEDOUT|ECONNRESET|quota exceeded|요청 한도|시간 초과)/i;
const QA_MISMATCH_RE = /(?:\bqa[_ -]?(?:mismatch|failed|reject|verification)\b|verdict[^\n]{0,20}reject|request_changes|structural_gate|work[-_ ]?product[^\n]{0,20}valid|검증\s*(?:불일치|실패|반려)|품질\s*(?:반려|실패)|QA\s*(?:불일치|실패|반려))/i;
const TOOL_RUNTIME_RE = /(?:\btool[_ -]?(?:failed|error|crash)\b|exit[_ ]?code\s*[1-9]\d*|\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED)\b|command failed|runtime error|도구\s*(?:실행\s*)?(?:오류|실패)|단계\s*실행\s*실패)/i;
const EXECUTION_BUDGET_RE = /\b(?:per_call_time_fuse_exceeded|turn_budget_exceeded)\b/i;
const QA_CONTRACT_MISSING_RE = /\bqa_artifact_input_contract_required\b/i;
const TOOL_NAME_RE = /\b(generate[-_]image|fetch[-_][a-z0-9-]+|publish[-_][a-z0-9-]+|scrape[-_][a-z0-9-]+|render[-_][a-z0-9-]+|upload[-_][a-z0-9-]+|cms[-_][a-z0-9-]+|[a-z][a-z0-9]+[-_](?:tool|step|api|worker))\b/i;
const HTTP_CODE_RE = /\b(?:HTTP|status)\s*[:=/]?\s*(50[0234]|429)\b|\b(50[0234]|429)\s+(?:bad gateway|service unavailable|gateway timeout|internal server error|too many requests|rate)/i;
const RETRY_COUNT_RE = /\b(\d{1,2})\s*(?:x|times?|retries?|attempts?|회)\b/i;
const clipText = (s: string, max: number): string => (s.length > max ? `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…` : s);

function extractSubjectLabel(text: string): { tool: string | null; code: string | null; retries: string | null } {
  const rawTool = TOOL_NAME_RE.exec(text)?.[1] ?? null;
  const tool = rawTool ? clipText(rawTool, 40) : null;
  const codeMatch = HTTP_CODE_RE.exec(text);
  const code = codeMatch?.[1] ?? codeMatch?.[2] ?? null;
  const retries = RETRY_COUNT_RE.exec(text)?.[1] ?? null;
  return { tool, code, retries };
}

/** Deterministic Korean contextualizer for escalation failures; returns null when no failure signal exists. */
export function contextualizeEscalationFailure(input: {
  decision?: string | null;
  reason?: string | null;
  evidence?: string | null;
  issueTitle?: string | null;
  nextAction?: string | null;
}): EscalationCardContext | null {
  const combined = [input.reason, input.evidence, input.issueTitle, input.nextAction]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join("\n");
  if (!combined) return null;
  const { tool, code, retries } = extractSubjectLabel(combined);
  const subject = tool ? `${tool} 도구` : "외부 도구";
  const retryText = retries ? `(${retries}회 재시도 후 중단)` : "(자동 진행 중단)";
  const pack = (ctx: EscalationCardContext): EscalationCardContext => ({
    ...ctx,
    titleSuffix: clipText(ctx.titleSuffix, 64),
    symptomKo: clipText(ctx.symptomKo, 220),
    nextActionKo: clipText(ctx.nextActionKo, 280),
    recommendationReason: clipText(ctx.recommendationReason, 900),
  });

  if (UPSTREAM_5XX_RE.test(combined)) {
    const codeLabel = code ?? "5xx";
    return pack({
      failureKind: "upstream_5xx",
      titleSuffix: tool ? `${tool} HTTP ${codeLabel} 오류` : `외부 도구 HTTP ${codeLabel} 오류`,
      symptomKo: `${subject} 호출에서 HTTP ${codeLabel} 서버 오류가 반복되어 진행이 중단되었습니다 ${retryText}.\n외부 서비스 상태를 확인한 뒤 실패 단계 재개 또는 입력/대체 경로 수정이 필요합니다.`,
      nextActionKo: `외부 ${subject}(HTTP ${codeLabel}) 정상화 여부를 확인한 뒤 실패 단계 재개(권장) 또는 대체 수단으로 재시도를 선택해 주세요.`,
      preferredOptionIds: ["resume-this-run", "retry-revised-input", "reassign-owner", "replan-mission", "approve"],
      recommendationReason: `외부 ${subject}의 일시적 HTTP ${codeLabel} 서버 오류는 처음부터 재시작하기보다 실패 단계만 재개하거나 대체 입력으로 재시도하는 편이 안전합니다.`,
      toolOrStepLabel: tool,
    });
  }
  if (TIMEOUT_RATE_RE.test(combined)) {
    const kindLabel = code === "429" ? "호출 한도(429)" : "응답 시간 초과·호출 제한";
    return pack({
      failureKind: "upstream_timeout_rate_limit",
      titleSuffix: tool ? `${tool} ${kindLabel}` : `외부 요청 ${kindLabel}`,
      symptomKo: `${subject} 요청이 ${kindLabel}으로 반복 실패해 자동 진행이 멈췄습니다 ${retryText}.\n잠시 대기 후 실패 단계를 재개하거나 호출 범위·입력을 줄여 재시도해야 합니다.`,
      nextActionKo: `${kindLabel} 해제 여부를 확인한 뒤 실패 단계 재개(권장) 또는 입력 범위 축소 후 재시도를 선택해 주세요.`,
      preferredOptionIds: ["resume-this-run", "retry-revised-input", "reassign-owner", "replan-mission", "approve"],
      recommendationReason: `${kindLabel} 오류는 완료된 앞 단계를 유지한 채 실패 단계만 재개하거나 호출량을 줄여 재시도하는 것이 가장 효율적입니다.`,
      toolOrStepLabel: tool,
    });
  }
  if (QA_MISMATCH_RE.test(combined)) {
    return pack({
      failureKind: "qa_verification_mismatch",
      titleSuffix: tool ? `${tool} 산출물 검증 불일치` : "산출물 QA 검증 불일치",
      symptomKo: `${tool ? `${tool} 단계의 ` : ""}산출물이 품질·구조 검증 기준과 일치하지 않아 반려되었습니다 ${retryText}.\n실패 사유에 맞춰 입력·지시를 보완해 재시도하거나 계획을 조정해야 합니다.`,
      nextActionKo: "반려된 산출물 검증 사유를 확인한 뒤 수정 지시·입력 보완 후 재시도(권장) 또는 미션 재계획을 선택해 주세요.",
      preferredOptionIds: ["retry-revised-input", "resume-this-run", "replan-mission", "reassign-owner", "approve"],
      recommendationReason: "검증 불일치는 동일 조건 재시작으로 해결되지 않으므로 입력·지시를 보완해 재시도하는 것을 권장합니다.",
      toolOrStepLabel: tool,
    });
  }
  if (TOOL_RUNTIME_RE.test(combined)) {
    return pack({
      failureKind: "tool_runtime_error",
      titleSuffix: tool ? `${tool} 실행 오류` : "도구 실행 오류",
      symptomKo: `${subject} 실행 중 런타임 오류가 발생해 자동 복구 한도에 도달했습니다 ${retryText}.\n입력값·실행 환경을 보완해 재시도하거나 담당을 재배정해야 합니다.`,
      nextActionKo: "도구 실행 오류 원인을 확인한 뒤 입력 보완 후 재시도(권장) 또는 실패 단계 재개를 선택해 주세요.",
      preferredOptionIds: ["retry-revised-input", "resume-this-run", "reassign-owner", "replan-mission", "approve"],
      recommendationReason: "도구 실행 오류는 실패 지점의 입력이나 실행 설정을 보완해 재시도하는 편이 불필요한 재작업을 줄입니다.",
      toolOrStepLabel: tool,
    });
  }
  if (EXECUTION_BUDGET_RE.test(combined)) {
    return pack({
      failureKind: "execution_budget_exceeded",
      titleSuffix: "실행 시간·턴 한도 초과",
      symptomKo: "에이전트 호출 시간 상한(time fuse) 또는 턴 예산이 초과되어 작업이 중단되었습니다.",
      nextActionKo: "현재 런을 이어서 재개하거나, 작업 범위를 나눠 입력을 보완해 재시도할지 선택해 주세요.",
      preferredOptionIds: ["resume-this-run", "retry-revised-input", "replan-mission"],
      recommendationReason: "호출 시간·턴 한도 초과는 완료된 진행을 유지한 채 실패 지점부터 재개하거나 작업 범위를 나눠 재시도하는 편이 안전합니다.",
      toolOrStepLabel: tool,
    });
  }
  if (QA_CONTRACT_MISSING_RE.test(combined)) {
    return pack({
      failureKind: "qa_artifact_contract_missing",
      titleSuffix: "QA 산출물 입력 계약 누락",
      symptomKo: "QA 단계의 산출물 입력 계약(toolArtifactContract·workProductSelectors)이 계획에 누락되어 자동 검증을 진행할 수 없습니다.",
      nextActionKo: "기존 빌드 산출물을 유지한 채 QA 입력 계약을 보완해 재계획(replan)을 진행해 주세요.",
      preferredOptionIds: ["replan-mission", "retry-revised-input"],
      recommendationReason: "QA 입력 계약이 계획에 없으면 같은 실행 재개만으로는 검증이 불가능하므로 계획을 보완하는 재계획이 가장 직접적인 해결 경로입니다.",
      toolOrStepLabel: tool,
    });
  }
  return null;
}

/** Promote the highest-priority non-restart admitted option if no option is already recommended. */
export function applyContextualRecommendation(
  options: ReadonlyArray<OperatorDecisionOption>,
  ctx: EscalationCardContext | null,
  resumeEligible?: boolean,
): OperatorDecisionOption[] {
  const admitted = resumeEligible === false
    && options.some((option) => option.id === "resume-this-run")
    && options.some((option) => option.id !== "resume-this-run")
    ? options.filter((option) => option.id !== "resume-this-run")
    : [...options];
  const gated = resumeEligible === false
    ? admitted.map((option) => option.id === "resume-this-run"
      ? { ...option, recommended: undefined, recommendationReason: undefined }
      : option)
    : admitted;
  if (gated.some((o) => o.recommended === true)) return gated;
  if (!ctx) return gated;
  const preferredOptionIds = resumeEligible === false
    ? ctx.preferredOptionIds.filter((id) => id !== "resume-this-run")
    : ctx.preferredOptionIds;
  const pickId = preferredOptionIds.find((id) => id !== WORKFLOW_RESTART_FROM_START_OPTION_ID && gated.some((o) => o.id === id));
  if (!pickId) return gated;
  const reason = clipText(ctx.recommendationReason, 900);
  return gated.map((option) => option.id === pickId
    ? { ...option, recommended: true, recommendationReason: reason }
    : option);
}

/** Contextual executable fallback options when no non-restartable preset matched; never recommends restart. */
export function buildContextualFallbackOptions(input: {
  failureContext?: string | null;
  hasFailedRun: boolean;
  resumeEligible?: boolean;
}): FailureContextCardOptionsResult | null {
  const ctx = contextualizeEscalationFailure({ reason: input.failureContext });
  if (!ctx) return null;
  const includeResume = input.hasFailedRun && input.resumeEligible !== false;
  const availableIds = new Set(includeResume
    ? ["resume-this-run", "retry-revised-input", "replan-mission", "cancel-mission"]
    : ["retry-revised-input", "replan-mission", "cancel-mission"]);
  const preferredId = ctx.preferredOptionIds.find((id) => id !== WORKFLOW_RESTART_FROM_START_OPTION_ID && availableIds.has(id))
    ?? "retry-revised-input";
  const options: RecoveryCardStructuredOption[] = [
    ...(includeResume ? [{
      id: "resume-this-run",
      action: "resume_run" as const,
      label: "실패 단계부터 재개",
      description: "이전 완료 단계를 유지하고 오류가 발생한 단계만 다시 실행합니다.",
      outcomeSummary: "기존 실행 기록의 실패 단계만 이어서 재실행합니다.",
      ...(preferredId === "resume-this-run" ? { recommended: true, recommendationReason: ctx.recommendationReason } : {}),
    }] : []),
    {
      id: "retry-revised-input",
      action: "revise_input_retry",
      label: "입력·조건 보완 후 재시도",
      description: "오류 원인을 반영해 입력값·지시 또는 대체 도구를 지정해 다시 실행합니다.",
      outcomeSummary: "보완된 입력·조건으로 실패 단계를 다시 시도합니다.",
      ...(preferredId === "retry-revised-input" ? { recommended: true, recommendationReason: ctx.recommendationReason } : {}),
    },
    {
      id: "replan-mission",
      action: "replan_mission",
      label: "재계획",
      description: "현재 실행 경로 대신 미션 계획을 다시 수립해 우회·재구성합니다.",
      outcomeSummary: "기존 경로 대신 새 계획으로 미션을 재구성합니다.",
      ...(preferredId === "replan-mission" ? { recommended: true, recommendationReason: ctx.recommendationReason } : {}),
    },
    {
      id: "reassign-owner",
      action: "reassign_owner",
      label: "담당·실행 경로 재배정",
      description: "다른 담당 에이전트 또는 대체 실행 구성으로 작업을 넘깁니다.",
      outcomeSummary: "오너가 대체 담당·실행 경로로 작업을 재배정해 진행합니다.",
    },
    {
      id: "cancel-mission",
      action: "cancel_mission",
      label: "미션 취소",
      description: "추가 복구를 중단하고 현재 미션을 종결합니다.",
      outcomeSummary: "미션을 종결하고 추가 실행·재시도를 모두 중단합니다.",
    },
  ];
  return {
    structuredOptions: options,
    recommendedOptionId: preferredId,
    recommendationReason: ctx.recommendationReason,
    prerequisiteNotice: null,
    reasonLine2: ctx.nextActionKo,
  };
}
