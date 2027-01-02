/**
 * Quality Replay Comparison — evaluator candidate replay의 순수 판정 비교 헬퍼.
 *
 * [목적] 케이스별 기대/baseline/candidate 판정을 받아 회귀(regression)와 실측 지표를
 *   계산한다. 출력의 { regressions, metrics } 는 quality.ts runCandidateReplay 의
 *   parseMeasuredReplayInput 계약(정수 totalCases >= 1, passedCases + failedCases ===
 *   totalCases, 정수 regressions >= 0)과 그대로 호환된다.
 * [fail-closed] 빈 케이스 목록, 빈 caseId/expectedVerdict, 중복 caseId 는 즉시 throw 하며,
 *   candidate 실행 오류·판정 결실(빈 값)은 절대 통과로 세지 않는다.
 * [순수성] DB·네트워크·환경 의존 없는 순수 함수 — 입력만이 결과를 결정한다.
 */

export interface ReplayCaseInput {
  caseId: string;
  expectedVerdict: string;
  baselineVerdict: string | null;
  candidateVerdict: string | null;
  candidateError?: string | null;
}

export interface ReplayCaseOutcome {
  caseId: string;
  expectedVerdict: string;
  baselinePassed: boolean;
  candidatePassed: boolean;
  regressed: boolean;
  failedReason: "candidate_error" | "missing_verdict" | "verdict_mismatch" | null;
}

export interface ReplayComparisonResult {
  regressions: number;
  metrics: { totalCases: number; passedCases: number; failedCases: number };
  passed: boolean;
  outcomes: ReplayCaseOutcome[];
  resultSummary: string;
}

function normalizeVerdict(value: string | null): string {
  return value === null ? "" : value.trim().toLowerCase();
}

export function computeReplayComparison(cases: readonly ReplayCaseInput[]): ReplayComparisonResult {
  if (cases.length === 0) {
    throw new Error("Replay comparison requires at least one case (fail-closed)");
  }

  const outcomes: ReplayCaseOutcome[] = [];
  const seenCaseIds = new Set<string>();

  for (const input of cases) {
    const caseId = input.caseId.trim();
    if (caseId === "") {
      throw new Error("Replay case requires a non-empty caseId");
    }
    if (seenCaseIds.has(caseId)) {
      throw new Error(`Replay caseId must be unique: duplicate "${caseId}"`);
    }
    seenCaseIds.add(caseId);

    const expectedVerdict = normalizeVerdict(input.expectedVerdict);
    if (expectedVerdict === "") {
      throw new Error(`Replay case "${caseId}" requires a non-empty expectedVerdict`);
    }

    const baselineVerdict = normalizeVerdict(input.baselineVerdict);
    const candidateVerdict = normalizeVerdict(input.candidateVerdict);
    const baselinePassed = baselineVerdict !== "" && baselineVerdict === expectedVerdict;

    let candidatePassed = false;
    let failedReason: ReplayCaseOutcome["failedReason"];
    if (typeof input.candidateError === "string" && input.candidateError !== "") {
      failedReason = "candidate_error";
    } else if (candidateVerdict === "") {
      failedReason = "missing_verdict";
    } else if (candidateVerdict !== expectedVerdict) {
      failedReason = "verdict_mismatch";
    } else {
      candidatePassed = true;
      failedReason = null;
    }

    outcomes.push({
      caseId,
      expectedVerdict,
      baselinePassed,
      candidatePassed,
      regressed: baselinePassed && !candidatePassed,
      failedReason,
    });
  }

  const totalCases = cases.length;
  const passedCases = outcomes.filter((outcome) => outcome.candidatePassed).length;
  const failedCases = totalCases - passedCases;
  const regressions = outcomes.filter((outcome) => outcome.regressed).length;

  // 불변식(구조적으로 보장): 각 케이스는 passed 또는 failed 에 정확히 한 번 기여하므로
  // passedCases + failedCases === totalCases, 그리고 모든 값은 음이 아닌 정수다.

  return {
    regressions,
    metrics: { totalCases, passedCases, failedCases },
    passed: regressions === 0 && failedCases === 0 && passedCases === totalCases,
    outcomes,
    resultSummary: `Replay comparison: ${passedCases}/${totalCases} passed, ${failedCases} failed, ${regressions} regressions.`,
  };
}
