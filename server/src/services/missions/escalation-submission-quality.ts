import { SERVER_EXECUTABLE_CARD_ACTIONS, type ServerExecutableCardAction } from "./human-card-options-contract.js";

export type EscalationQualityWarningCode =
  | "generic_only_escalation"
  | "missing_structured_options"
  | "missing_recommendation"
  | "missing_alternatives_summary";

export type EscalationSubmissionQualityStatus =
  | "complete"
  | "needs_enrichment"
  | "rejected_generic_only";

export type EscalationStructuredOptionLike = {
  readonly id?: string | null;
  readonly label?: string | null;
  readonly action?: string | null;
  readonly outcomeSummary?: string | null;
  readonly recommended?: boolean | null;
  readonly recommendationReason?: string | null;
};

export type EscalationSubmissionQualityInput = {
  readonly decision?: string | null;
  readonly reason?: string | null;
  readonly nextAction?: string | null;
  readonly evidence?: string | null;
  readonly structuredOptions?: ReadonlyArray<EscalationStructuredOptionLike> | null;
  readonly recommendedOptionId?: string | null;
  readonly recommendationReason?: string | null;
};

export type EscalationSubmissionQualityAssessment = {
  readonly status: EscalationSubmissionQualityStatus;
  readonly isGenericOnly: boolean;
  readonly hasConcreteStructuredOptions: boolean;
  readonly hasRecommendation: boolean;
  readonly hasAlternativesSummary: boolean;
  readonly warnings: EscalationQualityWarningCode[];
  readonly guidance: string | null;
};

const EDGE_STRIP_CHAR_RE = /[\s\p{P}]/u;

const KOREAN_BOILERPLATE_PHRASES: readonly string[] = [
  "확인해 주세요", "확인해주세요", "확인 부탁드립니다", "확인 바랍니다", "확인 필요",
  "올바른 값을 주세요", "올바른 값을 입력해 주세요", "올바른 값을 입력해주세요",
  "올바른 url을 주세요", "올바른 url을 입력해 주세요", "올바른 url을 입력해주세요", "올바른 주소를 주세요",
  "입력해 주세요", "입력해주세요", "입력 필요", "알려주세요", "알려 주세요",
  "조치해 주세요", "조치해주세요", "처리해 주세요", "처리해주세요",
  "승인해 주세요", "승인해주세요", "검토해 주세요", "검토해주세요", "도움이 필요합니다",
];

const ENGLISH_BOILERPLATE_PHRASES: readonly string[] = [
  "please check", "please confirm", "please advise", "please review", "please help",
  "please provide a valid value", "please provide the correct value",
  "please provide the correct url", "please enter a valid value",
  "need input", "need help", "input required", "action required",
  "stuck", "blocked", "failed", "error", "unknown", "n/a", "tbd", "todo",
];

const GENERIC_BOILERPLATE_SET = new Set<string>([
  ...KOREAN_BOILERPLATE_PHRASES,
  ...ENGLISH_BOILERPLATE_PHRASES,
]);

const KOREAN_ALTERNATIVES_RE = /대안|후보|우회|탐색|조회|대체|불가/;
const ENGLISH_ALTERNATIVES_RE = /\b(?:alternatives?|candidates?|workarounds?|searched|explored|exhausted|no\s+other)\b/i;

const GENERIC_REJECTION_GUIDANCE =
  "단순 확인·입력 요청 문구만으로는 사람 결정 카드를 상정할 수 없습니다. 먼저 실행 가능한 대안·근접 후보를 탐색한 뒤 구체적 원인과 함께 structuredOptions(2개 이상) 및 recommendedOptionId/recommendationReason을 제출하거나, 탐색한 대안과 대체 불가 사유를 reason/nextAction에 명시하세요. "
  + "(Explore feasible alternatives/candidates first and supply concrete reason/nextAction plus structuredOptions + recommendedOptionId/recommendationReason, or document searched alternatives and why none apply.)";

const ENRICHMENT_GUIDANCE =
  "사람 상정 전 실행 가능한 대안·근접 후보를 먼저 탐색해 structuredOptions(2개 이상)와 recommendedOptionId/recommendationReason으로 제시하거나, 탐색한 대안 및 대체 불가 사유를 reason/evidence에 기록하세요. "
  + "(Explore feasible alternatives/candidates first and supply structuredOptions + recommendedOptionId/recommendationReason, or document searched alternatives and why none apply.)";

/** Linear-time Unicode-safe whitespace + leading/trailing punctuation normalizer (zero regex backtracking). */
function normalizeEscalationText(text?: string | null): string {
  if (typeof text !== "string") return "";
  let start = 0;
  let end = text.length;
  while (start < end && EDGE_STRIP_CHAR_RE.test(text[start]!)) start += 1;
  while (end > start && EDGE_STRIP_CHAR_RE.test(text[end - 1]!)) end -= 1;
  if (start >= end) return "";
  return text.slice(start, end).replace(/\s+/g, " ");
}

const trimText = (value?: string | null): string => (typeof value === "string" ? value.trim() : "");

function resolveOptionId(option: EscalationStructuredOptionLike): string {
  const explicit = trimText(option.id);
  if (explicit) return explicit;
  const action = trimText(option.action);
  if (action && Object.hasOwn(SERVER_EXECUTABLE_CARD_ACTIONS, action)) {
    return SERVER_EXECUTABLE_CARD_ACTIONS[action as ServerExecutableCardAction].optionId;
  }
  return "";
}

/** Returns true for empty/punctuation-only strings or bare generic boilerplate pleas without concrete diagnostics. */
export function isGenericEmptyEscalationText(text?: string | null): boolean {
  const normalized = normalizeEscalationText(text);
  if (normalized.length === 0) return true;
  return GENERIC_BOILERPLATE_SET.has(normalized.toLowerCase());
}

/** Evaluates escalation/request_input quality without turning agent prose into execution authority. */
export function assessEscalationSubmissionQuality(
  input: EscalationSubmissionQualityInput,
): EscalationSubmissionQualityAssessment {
  const options = Array.isArray(input.structuredOptions) ? input.structuredOptions : [];
  const hasConcreteStructuredOptions =
    options.length >= 2
    && options.every((opt) => Boolean(opt && typeof opt === "object" && !isGenericEmptyEscalationText(opt.label)));

  const topRecommendedId = trimText(input.recommendedOptionId);
  const topRecommendationReason = trimText(input.recommendationReason);
  const matchedRecommendedOption = hasConcreteStructuredOptions && topRecommendedId
    ? options.find((opt) => resolveOptionId(opt) === topRecommendedId)
    : undefined;
  const hasRecommendation = hasConcreteStructuredOptions && (
    options.some((opt) => opt.recommended === true)
    || Boolean(
      matchedRecommendedOption
      && (topRecommendationReason.length > 0 || trimText(matchedRecommendedOption.recommendationReason).length > 0),
    )
  );

  // Strip retry-exhaustion boilerplate inside P0-14 structured admission JSON before prose keyword scan.
  const rawEvidence = trimText(input.evidence);
  const sanitizedEvidence = rawEvidence.startsWith("{")
    ? rawEvidence.replace(/\bexhausted\b/gi, "")
    : rawEvidence;
  const combinedText = [trimText(input.reason), trimText(input.nextAction), sanitizedEvidence]
    .filter(Boolean)
    .join("\n");
  const hasAlternativesSummary =
    hasConcreteStructuredOptions
    || KOREAN_ALTERNATIVES_RE.test(combinedText)
    || ENGLISH_ALTERNATIVES_RE.test(combinedText);

  const isGenericOnly =
    !hasConcreteStructuredOptions
    && isGenericEmptyEscalationText(input.reason)
    && isGenericEmptyEscalationText(input.nextAction);

  if (isGenericOnly) {
    return {
      status: "rejected_generic_only",
      isGenericOnly: true,
      hasConcreteStructuredOptions,
      hasRecommendation,
      hasAlternativesSummary,
      warnings: ["generic_only_escalation"],
      guidance: GENERIC_REJECTION_GUIDANCE,
    };
  }

  const warnings: EscalationQualityWarningCode[] = [];
  if (!hasConcreteStructuredOptions) warnings.push("missing_structured_options");
  if (hasConcreteStructuredOptions && !hasRecommendation) warnings.push("missing_recommendation");
  if (!hasAlternativesSummary) warnings.push("missing_alternatives_summary");

  return {
    status: warnings.length === 0 ? "complete" : "needs_enrichment",
    isGenericOnly: false,
    hasConcreteStructuredOptions,
    hasRecommendation,
    hasAlternativesSummary,
    warnings,
    guidance: warnings.length > 0 ? ENRICHMENT_GUIDANCE : null,
  };
}
