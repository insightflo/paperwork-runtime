import { buildQaReworkArtifactInstructionLine } from "../../work-products/artifact-registration-instructions.js";
import type { WorkflowVerdictFinding } from "@paperwork/shared";

export const WORKFLOW_REWORK_CONTRACT_KIND = "workflow_qa_rework";

/** Recurrence is diagnostic only; the original structured finding layers remain authoritative. */
export type QaRecurrencePromotion = {
  readonly findings: readonly WorkflowVerdictFinding[];
  /** Kept for caller compatibility. Recurrence no longer promotes findings. */
  readonly promotedFindingIds: readonly string[];
  readonly recurringFindingIds: readonly string[];
};

/**
 * Matching IDs identify recurrence for display only. They never change cause, routing, or authority.
 */
export function applyRecurrencePromotion(
  current: readonly WorkflowVerdictFinding[] | null,
  prior: readonly WorkflowVerdictFinding[] | null,
): QaRecurrencePromotion {
  const findings = current ?? [];
  const priorIds = new Set((prior ?? []).map((finding) => finding.id));
  return {
    findings,
    promotedFindingIds: [],
    recurringFindingIds: findings.filter((finding) => priorIds.has(finding.id)).map((finding) => finding.id),
  };
}

/**
 * Adds a scope note only for findings officially declared as source data. The second argument is retained
 * for compatibility and cannot relabel a finding or mark it outside producer scope.
 */
export function renderSourceScopeTag(
  findings: readonly WorkflowVerdictFinding[],
  _legacyPromotedFindingIds: ReadonlySet<string> = new Set(),
): string {
  const declaredLines = findings.filter((finding) => finding.layer === "source_data")
    .map((finding) => `- (${finding.id}) ${finding.summary}`);
  return declaredLines.length
    ? ["#### [생산자 범위 밖 — 원천 데이터 결함] 아래 항목은 공식 QA 판정에서 source_data로 선언되었습니다:", ...declaredLines].join("\n")
    : "";
}

export type QaReworkFeedback = {
  readonly qaStepId: string;
  readonly qaIssueId: string | null;
  readonly feedback: string | null;
  /** [rework findings delivery] 구조화 QA 판정 findings(선언 계층 원본). 표시·지시용 데이터일 뿐
   *    실행 권위가 아니다. null = 미제출/구버전 판정 — 기존 출력과 동일하게 렌더된다. */
  readonly findings?: readonly WorkflowVerdictFinding[] | null;
};

// [S1-50] findings 의 괄호 안 id 는 항목 구별용 라벨이다 — 생산자가 이를 코드/파일 검색어로
//   오해해 재귀 grep 을 돌려 시간 퓨즈 초과·런 종료까지 간 사고 예방. 생산자 전용 문구이며,
//   id 는 재검수 재발 판정에 재사용되므로 무의미하다고 쓰지 않는다. 런타임이 이 텍스트를
//   파싱하지 않는다(코멘트는 표시 전용).
const REWORK_FINDING_LABEL_NOTE = {
  ko: "안내: 각 항목의 괄호 안 이름은 지적 항목을 구별하는 라벨일 뿐입니다 — 파일이나 코드에서 이 이름을 검색하지 말고, 항목 설명에 따라 작업 산출물을 수정하세요.",
  en: "Note: the finding name in parentheses below is only a label that tells the findings apart — do not search files or code for it; correct the work product from the finding description.",
} as const;
export type ProducerWorkProductRef = {
  readonly title: string;
  readonly ref: string;
};

export type WorkflowReworkContract = {
  readonly kind: typeof WORKFLOW_REWORK_CONTRACT_KIND;
  readonly producerStepId: string;
  readonly currentIteration: number;
  readonly maxIterations: number;
  readonly iterationLabel: string;
  readonly qaFeedbacks: readonly QaReworkFeedback[];
  readonly dependencyArtifacts: string | null;
  readonly producerIssueInstruction: string | null;
  readonly producerWorkProducts: readonly ProducerWorkProductRef[];
  readonly requiredActions: readonly string[];
  readonly createdAt: string;
};

export function buildWorkflowReworkContract(input: {
  readonly producerStepId: string;
  readonly qaFeedbacks: readonly QaReworkFeedback[];
  readonly currentIteration: number;
  readonly maxIterations: number;
  readonly dependencyArtifacts?: string | null;
  readonly producerIssueInstruction?: string | null;
  readonly producerWorkProducts?: readonly ProducerWorkProductRef[];
  readonly createdAt?: Date;
}): WorkflowReworkContract {
  const nextIteration = input.currentIteration + 1;
  return {
    kind: WORKFLOW_REWORK_CONTRACT_KIND,
    producerStepId: input.producerStepId,
    currentIteration: input.currentIteration,
    maxIterations: input.maxIterations,
    iterationLabel: `${nextIteration}/${input.maxIterations}`,
    qaFeedbacks: input.qaFeedbacks.map((feedback) => ({ ...feedback })),
    dependencyArtifacts: input.dependencyArtifacts ?? null,
    producerIssueInstruction: input.producerIssueInstruction ?? null,
    producerWorkProducts: (input.producerWorkProducts ?? []).map((wp) => ({ ...wp })),
    requiredActions: [
      "Treat this rework contract as the primary instruction for the current run.",
      // [surgical revision] 외과수술적 수정 지시 — 브리프 렌더 제약(requiredActions 첫 4개, 컴팩트 헤더 3개,
      //   항목당 260자) 안에 전문이 들어가도록 index 1 + 길이 제한 유지. 어휘는 도메인 중립(work products/
      //   derived values) — 특정 산출물 유형(문서·코드·데이터)을 전제하지 않는다(엔진은 전 워크플로 공통).
      "Revise surgically: edit your prior registered work products in place; change only what the QA feedback flags plus parts that directly depend on it (derived values, aggregates, indexes, references); keep unaffected parts unchanged — do not rebuild from scratch.",
      "Do not close as already complete unless the requested changes are reflected in the deliverable.",
      "If the corrected artifact already exists, verify it satisfies the feedback and register that artifact.",
    ],
    createdAt: (input.createdAt ?? new Date()).toISOString(),
  };
}

export function readWorkflowReworkContract(value: unknown): WorkflowReworkContract | null {
  const record = readRecord(value);
  if (record?.kind !== WORKFLOW_REWORK_CONTRACT_KIND) return null;
  const producerStepId = readString(record.producerStepId);
  const currentIteration = readNumber(record.currentIteration);
  const maxIterations = readNumber(record.maxIterations);
  const iterationLabel = readString(record.iterationLabel);
  if (!producerStepId || !iterationLabel) return null;
  const qaFeedbacks = Array.isArray(record.qaFeedbacks)
    ? record.qaFeedbacks.map(readQaFeedback).filter((entry): entry is QaReworkFeedback => entry !== null)
    : [];
  return {
    kind: WORKFLOW_REWORK_CONTRACT_KIND,
    producerStepId,
    currentIteration,
    maxIterations,
    iterationLabel,
    qaFeedbacks,
    dependencyArtifacts: readString(record.dependencyArtifacts),
    producerIssueInstruction: readString(record.producerIssueInstruction),
    producerWorkProducts: readWorkProductRefs(record.producerWorkProducts),
    requiredActions: readStringArray(record.requiredActions),
    createdAt: readString(record.createdAt) ?? new Date(0).toISOString(),
  };
}

export function renderWorkflowReworkComment(contract: WorkflowReworkContract, language: "ko" | "en" = "en"): string {
  const t = (ko: string, en: string) => language === "ko" ? ko : en; const multi = contract.qaFeedbacks.length > 1;
  const qaList = contract.qaFeedbacks
    .map((feedback) => t(`- 검증 단계(QA) \`${feedback.qaStepId}\` (issue ${feedback.qaIssueId ?? "unknown"})에서 수정을 요청했습니다`, `- QA step \`${feedback.qaStepId}\` (issue ${feedback.qaIssueId ?? "unknown"}) requested changes`))
    .join("\n");
  const feedbackSections = contract.qaFeedbacks
    .map((feedback, index) => {
      const sectionHeader = multi ? `\n#### QA feedback ${index + 1}: \`${feedback.qaStepId}\`` : "";
      const body = feedback.feedback
        ?? t("검증 업무에서 피드백을 찾지 못했습니다. 진행하기 전에 검증 업무의 기록을 확인해 주세요.", "No QA feedback comment was found on the validator issue. Inspect the validator issue before proceeding.");
      return `${sectionHeader}${sectionHeader ? "\n" : ""}${body}`;
    })
    .join("\n");
  // [rework findings delivery] 모든 반려 QA 의 구조 findings 를 계층별로 분리해 한 번만 나열한다.
  //   source_data 는 renderSourceScopeTag 의 범위 밖 섹션으로만 나온다(생산자 작업 아님),
  //   findings 가 없는 QA 는 기존 렌더를 그대로 둔다(레거시 계약 바이트 동일 출력).
  // [S1-50] 라벨 안내 한 줄은 커멘트당 한 번, 첫 findings 헤딩 바로 다음에만 붙는다.
  const firstFindingsQaIndex = contract.qaFeedbacks.findIndex((feedback) => (feedback.findings ?? []).length > 0);
  const findingsSections = contract.qaFeedbacks.flatMap((feedback, index) => {
    const findings = feedback.findings ?? [];
    if (findings.length === 0) return [];
    const artifactFindings = findings.filter((finding) => finding.layer === "artifact");
    const sourceScopeFindings = findings.filter((finding) => finding.layer === "source_data");
    const header = multi
      ? t(`#### 검증 ${index + 1}(\`${feedback.qaStepId}\`)의 지적 항목 — [artifact] 항목은 모두 수정`, `#### Findings from QA ${index + 1}: \`${feedback.qaStepId}\` — fix every [artifact] item`)
      : t("#### 검증 지적 항목 — [artifact] 항목은 모두 수정", "#### QA findings — fix every [artifact] item");
    const labelNote = index === firstFindingsQaIndex ? [t(REWORK_FINDING_LABEL_NOTE.ko, REWORK_FINDING_LABEL_NOTE.en)] : [];
    return [
      header,
      ...labelNote,
      ...artifactFindings.map((finding) => `- [artifact] (${finding.id}) ${finding.summary}`),
      ...(sourceScopeFindings.length > 0 ? [renderSourceScopeTag(sourceScopeFindings)] : []),
    ];
  });
  const instructionSection = contract.producerIssueInstruction
    ? `### Original producer issue instruction (the task this step implements):\n${contract.producerIssueInstruction}`
    : null;
  const ownProductsSection = contract.producerWorkProducts.length > 0
    ? [
        "### Prior work products registered on this issue (verify they satisfy the feedback, update or re-register)",
        ...contract.producerWorkProducts.map((wp) => `- ${wp.title} → ${wp.ref}`),
      ].join("\n")
    : null;
  // [surgical revision] 전문 지침 — 잘된 부분은 그대로 두고 지적된 부분(+직접 영향 부분)만 고친다.
  //   comment 는 절단 없이 전문이 보이므로 상세 규칙을 여기에 둔다(requiredActions 는 브리프 요약).
  //   도메인 중립 어휘 사용 — 문서(요약/목차)든 코드(계산값/참조)든 데이터든 동일 원칙이 적용된다.
  const surgicalSection = [
    "### How to apply this rework (surgical revision)",
    "- Start from your prior registered work products above: load the current output and edit it in place — do not regenerate the work product from scratch.",
    "- Change only what the QA feedback flags, plus anything that directly depends on the changed part (for example: derived values, aggregates, summaries, indexes, or references computed from it).",
    "- Keep unaffected parts exactly as they are — do not rephrase, restructure, or refresh anything the feedback did not flag.",
    "- A wholesale rewrite that discards accepted work is itself a rework failure, even if the flagged items are fixed.",
  ].join("\n");
  return [
    t("## 작업 흐름 검증 후 재작업을 요청했습니다 (Workflow QA rework request)", "## Workflow QA rework request"),
    "",
    t(`생산 단계 \`${contract.producerStepId}\`를 재작업 상태로 되돌렸습니다. 아래 검증 단계에서 수정을 요청했기 때문입니다. 다음 행동: 기존 산출물에서 지적된 부분과 직접 영향받는 부분만 수정하고, 등록 후 재검을 요청해 주세요. 이 기록은 재실행 완료를 뜻하지 않습니다.`, `Producer step \`${contract.producerStepId}\` was reset for rework because the following QA validator(s) requested changes. Next action: revise the flagged and directly affected parts of prior work products, register them, then request recheck. This record does not confirm re-execution.`),
    qaList,
    t(`- 재작업 회차: ${contract.iterationLabel}`, `- Rework iteration: ${contract.iterationLabel}`),
    ...findingsSections,
    instructionSection,
    ownProductsSection,
    surgicalSection,
    buildQaReworkArtifactInstructionLine({ feedbackScope: multi ? "ALL listed QA feedback above" : "the QA feedback" }),
    ...contract.requiredActions.map((action) => `- ${action}`),
    contract.dependencyArtifacts,
    "",
    feedbackSections,
  ].filter((line): line is string => line !== null).join("\n");
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readStringArray(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

function readQaFeedback(value: unknown): QaReworkFeedback | null {
  const record = readRecord(value);
  if (!record) return null;
  const qaStepId = readString(record.qaStepId);
  if (!qaStepId) return null;
  return {
    qaStepId,
    qaIssueId: readString(record.qaIssueId),
    feedback: readString(record.feedback),
    // [rework findings delivery] 항목 단위로 걸러낸다 — 한 항목이 깨져도 나머지 계약/유효 항목을
    //   잃지 않는다(Gate 1: readQaFeedback filters findings item by item, never the whole array).
    findings: readFindings(record.findings),
  };
}

/** 저장된 findings 읽기 — 유효 항목이 하나도 없으면 null(레거시 계약과 동일 취급). */
function readFindings(value: unknown): readonly WorkflowVerdictFinding[] | null {
  if (!Array.isArray(value)) return null;
  const findings = value.map(readFinding).filter((entry): entry is WorkflowVerdictFinding => entry !== null);
  return findings.length > 0 ? findings : null;
}

function readFinding(value: unknown): WorkflowVerdictFinding | null {
  const record = readRecord(value);
  if (!record) return null;
  const id = readString(record.id);
  const summary = readString(record.summary);
  if (!id || !summary) return null;
  if (record.layer !== "source_data" && record.layer !== "artifact") return null;
  return { id, summary, layer: record.layer };
}

function readWorkProductRefs(value: unknown): readonly ProducerWorkProductRef[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry): ProducerWorkProductRef | null => {
      const record = readRecord(entry);
      if (!record) return null;
      const title = readString(record.title);
      const ref = readString(record.ref);
      if (!title || !ref) return null;
      return { title, ref };
    })
    .filter((entry): entry is ProducerWorkProductRef => entry !== null);
}
