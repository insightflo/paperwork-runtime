import { joinPromptSections } from "./prompt-utils.js";

const REWORK_CONTRACT_KIND = "workflow_qa_rework";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asStringArray(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

function truncateBriefLine(value: string, max = 520): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > max ? `${normalized.slice(0, max - 3)}...` : normalized;
}

/** findings 요약은 무절단 — 줄바꿈/공백런만 정규화한다(스키마 한도 300자 이내 보존). */
function normalizeBriefFindingText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

// [S1-50] findings 의 괄호 안 id 는 항목 구별용 라벨이다 — 생산자가 이를 코드/파일 검색어로
//   오해해 재귀 grep 을 돌려 시간 퓨즈 초과·런 종료까지 간 사고 예방. 생산자 전용 영문 고정
//   한 줄(브리프는 영문만, 줄 단위 조립 — joinPromptSections 는 trim 만 하므로 개행 금지).
//   id 는 재검수 재발 판정에 재사용되므로 무의미하다고 쓰지 않고, 런타임이 이 텍스트를 파싱하지 않는다.
const REWORK_FINDING_LABEL_NOTE =
  "  Note: the finding name in parentheses below is only a label that tells the findings apart — do not search files or code for it; correct the work product from the finding description.";

type BriefFinding = { id: string; summary: string; layer: "source_data" | "artifact" };

/** [rework findings delivery] 저장 findings 의 방어적 항목별 판독 — 깨진 항목만 버린다(계약 reader 와 동일 규칙). */
function readBriefFindings(value: unknown): readonly BriefFinding[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): BriefFinding[] => {
    const record = asRecord(entry);
    const id = asString(record?.id);
    const summary = asString(record?.summary);
    const layer = record?.layer === "source_data" || record?.layer === "artifact" ? record.layer : null;
    return id && summary && layer ? [{ id, summary, layer }] : [];
  });
}

export function buildWorkflowReworkContractBriefLines(value: unknown): readonly string[] {
  const contract = asRecord(value);
  if (contract?.kind !== REWORK_CONTRACT_KIND) return [];

  const producerStepId = asString(contract.producerStepId);
  const iterationLabel = asString(contract.iterationLabel);
  const qaFeedbacks = Array.isArray(contract.qaFeedbacks)
    ? contract.qaFeedbacks.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];
  if (!producerStepId || qaFeedbacks.length === 0) return [];

  const dependencyArtifacts = asString(contract.dependencyArtifacts);
  const requiredActions = asStringArray(contract.requiredActions);
  const producerIssueInstruction = asString(contract.producerIssueInstruction);
  const producerWorkProducts = Array.isArray(contract.producerWorkProducts)
    ? contract.producerWorkProducts.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];
  return [
    "Workflow rework contract:",
    `- Rework target: ${producerStepId}${iterationLabel ? ` (${iterationLabel})` : ""}`,
    "- Current run priority: resolve the latest REQUEST_CHANGES below before registering artifacts or completing the issue.",
    ...requiredActions.slice(0, 4).map((action) => `- Required: ${truncateBriefLine(action, 260)}`),
    producerIssueInstruction ? `- Original issue instruction: ${truncateBriefLine(producerIssueInstruction, 500)}` : null,
    producerWorkProducts.length > 0
      ? joinPromptSections([
          "- Your prior work products on this issue (verify, update, or re-register):",
          ...producerWorkProducts.slice(0, 8).map((wp) => `  - ${asString(wp.title) ?? "artifact"} → ${asString(wp.ref) ?? "(no ref)"}`),
        ], "\n")
      : null,
    ...qaFeedbacks.flatMap((feedback, index) => {
      const qaStepId = asString(feedback.qaStepId) ?? `qa-${index + 1}`;
      const qaIssueId = asString(feedback.qaIssueId);
      const body = asString(feedback.feedback) ?? "No QA feedback text was recorded.";
      // [rework findings delivery] findings 전문은 최우선 태스크 블록에 한 번만 출력된다 —
      //   상세 섹션은 반복하지 않고 참조만 남긴다. 모든 반려 QA 를 나열한다(slice 제거).
      const findingsCount = readBriefFindings(feedback.findings).length;
      return [
        `- QA feedback ${index + 1}: ${qaStepId}${qaIssueId ? ` (${qaIssueId})` : ""}`,
        findingsCount > 0 ? `  Structured findings (${findingsCount}): full list in the CURRENT REWORK TASK block above.` : null,
        `  ${truncateBriefLine(body)}`,
      ].filter((line): line is string => line !== null);
    }),
    dependencyArtifacts
      ? joinPromptSections(["- Current dependency artifacts:", truncateBriefLine(dependencyArtifacts, 900)], "\n")
      : null,
  ].filter((line): line is string => line !== null);
}

// [QA rework context reduction] rework 계약이 있으면 brief 선두에 올라가는 compact 최우선 블록.
//   긴 runtime/issue 컨텍스트보다 먼저 보이게 해서 producer가 rework를 무시하고 complete 하는 사고(GAZ-265 케이스) 방지.
//   구조 findings 가 있으면 모든 반려 QA 의 findings 전문 + 필수 수정 + dependency ref + closeout 금지를 담고,
//   findings 이 없어도 반려 QA 가 둘 이상이면 1줄-per-QA 로 전원 노출한다(Rework 1). 정확히 1개 QA &
//   findings 없음일 때만 기존 최신 QA 실패 1줄 형태를 그대로 유지한다(중복 원문/코멘트는 배제).
export function buildWorkflowReworkTaskHeader(value: unknown): readonly string[] {
  const contract = asRecord(value);
  if (contract?.kind !== REWORK_CONTRACT_KIND) return [];

  const producerStepId = asString(contract.producerStepId);
  const iterationLabel = asString(contract.iterationLabel);
  const qaFeedbacks = Array.isArray(contract.qaFeedbacks)
    ? contract.qaFeedbacks.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];
  if (!producerStepId || qaFeedbacks.length === 0) return [];

  const dependencyArtifacts = asString(contract.dependencyArtifacts);
  const requiredActions = asStringArray(contract.requiredActions);
  const producerIssueInstruction = asString(contract.producerIssueInstruction);
  const producerWorkProducts = Array.isArray(contract.producerWorkProducts)
    ? contract.producerWorkProducts.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null)
    : [];

  // [rework findings delivery / Rework 1(Gate 3)] 최우선 블록은 모든 반려 QA 를 나열한다:
  //   구조 findings 가 하나라도 있으면 findings 전문(무절단)을 계층별로 분리해 출력하고(latest-QA
  //   단일 노출/4개 제한 제거), findings 이 없어도 QA 가 둘 이상이면 아래 1줄-per-QA 경로로 전원을
  //   노출한다 — 마지막 QA 만 보이던 구멍(mechanical feedback/레거시 계약 포함).
  //   정확히 1개 QA & findings 없음일 때만 기존 'Latest QA failure' 단일 라인 출력을 바이트 단위로
  //   보존한다(회귀 계약 — rework-findings-delivery test 4).
  const findingsByQa = qaFeedbacks.map((feedback) => ({
    qaStepId: asString(feedback.qaStepId),
    qaIssueId: asString(feedback.qaIssueId),
    feedback: asString(feedback.feedback),
    findings: readBriefFindings(feedback.findings),
  }));
  if (qaFeedbacks.length === 1 && !findingsByQa.some((entry) => entry.findings.length > 0)) {
    const latestQa = qaFeedbacks[0]!;
    const latestQaStepId = asString(latestQa.qaStepId) ?? "qa";
    const latestQaIssueId = asString(latestQa.qaIssueId);
    const latestFeedback = asString(latestQa.feedback) ?? "No QA feedback text was recorded.";
    return [
      "=== CURRENT REWORK TASK (highest priority — resolve before anything else) ===",
      `- Target step: ${producerStepId}${iterationLabel ? ` | iteration ${iterationLabel}` : ""}`,
      `- Latest QA failure (${latestQaStepId}${latestQaIssueId ? ` ${latestQaIssueId}` : ""}): ${truncateBriefLine(latestFeedback, 600)}`,
      ...requiredActions.slice(0, 3).map((action) => `- Required: ${truncateBriefLine(action, 220)}`),
      producerIssueInstruction ? `- Original instruction: ${truncateBriefLine(producerIssueInstruction, 300)}` : null,
      producerWorkProducts.length > 0
        ? `- Own prior products: ${producerWorkProducts.slice(0, 4).map((wp) => `${asString(wp.title) ?? "artifact"}→${truncateBriefLine(asString(wp.ref) ?? "", 120)}`).join("; ")}`
        : null,
      dependencyArtifacts ? `- Dependency artifacts: ${truncateBriefLine(dependencyArtifacts, 400)}` : null,
      "- FORBIDDEN: do NOT call /workflow/complete or mark done until the REQUEST_CHANGES above is resolved and the artifact is updated or re-registered.",
      "=== end rework task ===",
    ].filter((line): line is string => line !== null);
  }

  const fixLines: string[] = [];
  const outOfScopeLines: string[] = [];
  for (const entry of findingsByQa) {
    for (const finding of entry.findings) {
      const summary = normalizeBriefFindingText(finding.summary);
      const qa = entry.qaStepId ?? "qa";
      if (finding.layer === "source_data") outOfScopeLines.push(`  - [${qa}] (${finding.id}) ${summary}`);
      else fixLines.push(`  - [${qa}] [artifact] (${finding.id}) ${summary}`);
    }
  }

  return [
    "=== CURRENT REWORK TASK (highest priority — resolve before anything else) ===",
    `- Target step: ${producerStepId}${iterationLabel ? ` | iteration ${iterationLabel}` : ""}`,
    ...(fixLines.length > 0
      ? ["- QA rework findings — fix EVERY artifact item below (all rejecting QAs, full text, never truncated):", REWORK_FINDING_LABEL_NOTE, ...fixLines]
      : []),
    ...(outOfScopeLines.length > 0
      ? ["- Out of producer scope (source_data — not your work; do not rework these):", ...outOfScopeLines]
      : []),
    ...findingsByQa.map((entry, index) =>
      `- QA feedback ${index + 1} (${entry.qaStepId ?? `qa-${index + 1}`}${entry.qaIssueId ? ` ${entry.qaIssueId}` : ""}): ${truncateBriefLine(entry.feedback ?? "No QA feedback text was recorded.", 600)}`),
    ...requiredActions.slice(0, 3).map((action) => `- Required: ${truncateBriefLine(action, 220)}`),
    producerIssueInstruction ? `- Original instruction: ${truncateBriefLine(producerIssueInstruction, 300)}` : null,
    producerWorkProducts.length > 0
      ? `- Own prior products: ${producerWorkProducts.slice(0, 4).map((wp) => `${asString(wp.title) ?? "artifact"}→${truncateBriefLine(asString(wp.ref) ?? "", 120)}`).join("; ")}`
      : null,
    dependencyArtifacts ? `- Dependency artifacts: ${truncateBriefLine(dependencyArtifacts, 400)}` : null,
    "- FORBIDDEN: do NOT call /workflow/complete or mark done until the REQUEST_CHANGES above is resolved and the artifact is updated or re-registered.",
    "=== end rework task ===",
  ].filter((line): line is string => line !== null);
}
