import type { OperatorDecisionDefinition, OperatorDecisionOption } from "@paperwork/shared/types/operator-decision";
import type { RecoveryOption } from "@paperwork/shared/validators/recovery-option";
import {
  SYMPTOM_EVIDENCE_POINTER, SYMPTOM_STATUS_FALLBACK,
} from "../missions/mission-owner-human-input-card.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID } from "../missions/workflow-restart-option.js";

type HumanReview = NonNullable<OperatorDecisionDefinition["humanReview"]>;

const RESTART_ID = WORKFLOW_RESTART_FROM_START_OPTION_ID;
const nonEmpty = (v: unknown): string | null =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
const clip = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…` : s;

// Maps all 12 non-restart registered RECOVERY_RISK_TABLE action types to admitted card option IDs.
const ACTION_TO_OPTION_IDS: Record<string, readonly string[]> = {
  retry_source_issue: ["resume-this-run", "retry-revised-input"],
  register_artifact_provenance: ["resume-this-run", "retry-revised-input"],
  "cms.intent.reapply": ["replay-publish-intent", "resume-this-run", "retry-revised-input"],
  resume_skipped_dependents: ["resume-this-run", "retry-revised-input"],
  adopt_producer_edits: ["resume-this-run", "retry-revised-input"],
  resume_mission: ["resume-this-run", "retry-revised-input"],
  recover_artifact: ["resume-this-run", "retry-revised-input"],
  reassign_owner: ["reassign-owner"],
  modify_execution_input: ["retry-revised-input", "replan-mission"],
  expand_cms_destination: ["retry-revised-input", "replan-mission"],
  access_privileged_resource: ["retry-revised-input", "replan-mission"],
  cancel_mission: ["cancel-mission"],
};

export function matchAdmittedOptionId(recoveryOpt: RecoveryOption, options: readonly OperatorDecisionOption[]): string | null {
  const actionType = recoveryOpt.action.type.trim();
  if (actionType === RESTART_ID) return null;
  for (const id of ACTION_TO_OPTION_IDS[actionType] ?? []) {
    if (id !== RESTART_ID && options.some((o) => o.id === id)) return id;
  }
  return null;
}

const INTERNAL_JARGON_PATTERNS = [
  /오너 언블록 앵커/,
  /자동 언블록 앵커/,
  /원천\s+[A-Z]+-\d+/,
  /오너에게 지시합니다/,
  /자동으로 계속할 수 없습니다/,
  /종결되거나 재실행할 수 없는 원천/,
  /도구 단계 복구 대상이 지정되지 않아/,
];

export function isStrippedSymptomText(text: unknown): boolean {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return true;
  return trimmed.includes(SYMPTOM_EVIDENCE_POINTER)
    || trimmed.includes(SYMPTOM_STATUS_FALLBACK)
    || INTERNAL_JARGON_PATTERNS.some((pattern) => pattern.test(trimmed));
}

const STATIC_FALLBACK_OPTION_DESCRIPTIONS = new Set([
  "실패 원인을 반영해 입력·조건을 수정한 뒤 해당 단계부터 다시 시도합니다.",
  "현재 실행 경로 대신 미션 계획을 다시 수립해 우회·재구성합니다.",
  "담당 에이전트나 실행 구성을 변경해 다시 진행합니다.",
  "추가 복구를 중단하고 미션 또는 해당 복구 요청을 종료합니다.",
  "이전 완료 단계를 유지하고 오류가 발생한 단계만 다시 실행합니다.",
  "오류 원인을 반영해 입력값·지시 또는 대체 도구를 지정해 다시 실행합니다.",
  "다른 담당 에이전트 또는 대체 실행 구성으로 작업을 넘깁니다.",
  "추가 복구를 중단하고 현재 미션을 종결합니다.",
  "실패한 단계부터 이 실행을 이어서 실행합니다. 이미 완료된 단계와 산출물은 그대로 보존됩니다.",
]);
const STEP_RESUME_FALLBACK_DESCRIPTION_RE =
  /^실패한 .{1,80} 단계부터 이 실행을 이어서 실행합니다\. 이미 완료된 단계와 산출물은 그대로 보존됩니다\.$/;

export function isBoilerplateOptionDescription(text: unknown): boolean {
  const trimmed = typeof text === "string" ? text.trim() : "";
  return !trimmed || STATIC_FALLBACK_OPTION_DESCRIPTIONS.has(trimmed)
    || STEP_RESUME_FALLBACK_DESCRIPTION_RE.test(trimmed)
    || trimmed.includes("오너에게 지시합니다") || trimmed.includes("오너 언블록 앵커");
}

export type RecoveryAnalysisTextOverlayInput = {
  validOptions: readonly RecoveryOption[];
  pickedLowRiskOption?: RecoveryOption | null;
  description: string | null;
  humanReview?: HumanReview;
  options: readonly OperatorDecisionOption[];
};
export type RecoveryAnalysisTextOverlayResult = {
  description: string | null;
  humanReview?: HumanReview;
  options: OperatorDecisionOption[];
  changed: boolean;
};

function optionEnrichment(option: RecoveryOption): string | null {
  const parts = [...new Set([nonEmpty(option.expectedOutcome), nonEmpty(option.whyThisResolvesCause)]
    .filter((value): value is string => Boolean(value)))];
  return parts.length > 0 ? clip(parts.map((part) => clip(part, 115)).join(" — "), 240) : null;
}

/** Applies analyst-authored Korean cause/context text without ever changing recommendation risk gates. */
export function applyRecoveryAnalysisTextOverlay(
  input: RecoveryAnalysisTextOverlayInput,
): RecoveryAnalysisTextOverlayResult {
  let changed = false;
  let description = input.description;
  let options: OperatorDecisionOption[] = [...input.options];
  const humanReview = input.humanReview ? { ...input.humanReview } : undefined;
  let causeSummary = nonEmpty(input.pickedLowRiskOption?.cause.summary) ?? null;
  for (const option of input.validOptions) {
    if (causeSummary) break;
    causeSummary = nonEmpty(option.cause.summary);
  }
  if (causeSummary) {
    if (humanReview) {
      if (isStrippedSymptomText(humanReview.symptom)) {
        humanReview.symptom = clip(causeSummary, 240);
        changed = true;
      }
      const existingInterp = nonEmpty((humanReview as { interpretation?: unknown }).interpretation);
      if (!existingInterp) {
        humanReview.interpretation = clip(causeSummary, 600);
        changed = true;
      } else if (!existingInterp.includes(causeSummary.slice(0, 24))) {
        humanReview.interpretation = clip(`${causeSummary} — ${existingInterp}`, 600);
        changed = true;
      }
    }
    if (isStrippedSymptomText(description)) {
      description = clip(causeSummary, 2000);
      changed = true;
    }
  }

  const enrichmentByOptionId = new Map<string, string>();
  const pickedLowRisk = input.pickedLowRiskOption ?? null;
  const orderedRecoveryOptions = pickedLowRisk
    ? [pickedLowRisk, ...input.validOptions.filter((option) => option.optionId !== pickedLowRisk.optionId)]
    : input.validOptions;
  for (const recoveryOpt of orderedRecoveryOptions) {
    if (recoveryOpt.action.type === RESTART_ID) continue;
    const targetId = matchAdmittedOptionId(recoveryOpt, input.options);
    const enrichment = optionEnrichment(recoveryOpt);
    if (targetId && enrichment && !enrichmentByOptionId.has(targetId)) enrichmentByOptionId.set(targetId, enrichment);
  }
  let optionsChanged = false;
  const nextOptions = input.options.map((opt) => {
    const enrichment = enrichmentByOptionId.get(opt.id);
    if (!enrichment || !isBoilerplateOptionDescription(opt.description)) return opt;
    optionsChanged = true;
    return { ...opt, description: enrichment };
  });
  if (optionsChanged) {
    options = nextOptions;
    changed = true;
  }
  return { description, humanReview, options, changed };
}
