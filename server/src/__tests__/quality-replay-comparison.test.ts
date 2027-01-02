import { describe, expect, it } from "vitest";
import { computeReplayComparison, type ReplayCaseInput } from "../services/quality-replay-comparison.js";

describe("computeReplayComparison", () => {
  it("passes when every case's candidate verdict matches the expected verdict", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "pass" },
      { caseId: "c2", expectedVerdict: "fail", baselineVerdict: "fail", candidateVerdict: "fail" },
    ]);

    expect(result.passed).toBe(true);
    expect(result.regressions).toBe(0);
    expect(result.metrics).toEqual({ totalCases: 2, passedCases: 2, failedCases: 0 });
    expect(result.outcomes).toHaveLength(2);
    expect(result.outcomes.every((o) => o.candidatePassed && o.failedReason === null && !o.regressed)).toBe(true);
  });

  it("normalizes verdicts with trim and lowercase before comparing", () => {
    const result = computeReplayComparison([
      { caseId: " c1 ", expectedVerdict: " Pass ", baselineVerdict: "PASS\n", candidateVerdict: " pass " },
    ]);

    expect(result.passed).toBe(true);
    expect(result.metrics.passedCases).toBe(1);
    expect(result.outcomes[0]).toMatchObject({
      caseId: "c1",
      expectedVerdict: "pass",
      baselinePassed: true,
      candidatePassed: true,
      regressed: false,
      failedReason: null,
    });
  });

  it("counts a candidate execution error as failed (candidate_error) and as a regression when baseline passed", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: null, candidateError: "adapter crashed" },
    ]);

    expect(result.passed).toBe(false);
    expect(result.metrics).toEqual({ totalCases: 1, passedCases: 0, failedCases: 1 });
    expect(result.regressions).toBe(1);
    expect(result.outcomes[0]).toMatchObject({
      baselinePassed: true,
      candidatePassed: false,
      regressed: true,
      failedReason: "candidate_error",
    });
  });

  it("lets a non-empty candidateError take precedence over a matching candidate verdict (fail-closed)", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "pass", candidateError: "timeout" },
    ]);

    expect(result.outcomes[0]).toMatchObject({
      candidatePassed: false,
      failedReason: "candidate_error",
      regressed: true,
    });
    expect(result.metrics.failedCases).toBe(1);
  });

  it("treats a candidate error as a plain failure (not a regression) when baseline also failed", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "fail", candidateVerdict: null, candidateError: "boom" },
    ]);

    expect(result.outcomes[0]).toMatchObject({
      baselinePassed: false,
      candidatePassed: false,
      regressed: false,
      failedReason: "candidate_error",
    });
    expect(result.regressions).toBe(0);
    expect(result.passed).toBe(false);
  });

  it("ignores null/empty candidateError and falls back to the verdict comparison", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "pass", candidateError: null },
      { caseId: "c2", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "pass", candidateError: "" },
    ]);

    expect(result.passed).toBe(true);
    expect(result.outcomes.every((o) => o.failedReason === null)).toBe(true);
  });

  it("counts a missing (null) candidate verdict as failed with missing_verdict", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: null, candidateVerdict: null },
    ]);

    expect(result.outcomes[0]).toMatchObject({
      baselinePassed: false,
      candidatePassed: false,
      regressed: false,
      failedReason: "missing_verdict",
    });
    expect(result.metrics).toEqual({ totalCases: 1, passedCases: 0, failedCases: 1 });
  });

  it("counts a blank candidate verdict string as missing_verdict and a regression when baseline passed", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "   " },
    ]);

    expect(result.outcomes[0]).toMatchObject({
      baselinePassed: true,
      candidatePassed: false,
      regressed: true,
      failedReason: "missing_verdict",
    });
    expect(result.regressions).toBe(1);
  });

  it("marks a verdict mismatch as failed without regression when the baseline also failed", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "fail", candidateVerdict: "fail" },
    ]);

    expect(result.outcomes[0]).toMatchObject({
      baselinePassed: false,
      candidatePassed: false,
      regressed: false,
      failedReason: "verdict_mismatch",
    });
    expect(result.regressions).toBe(0);
    expect(result.metrics).toEqual({ totalCases: 1, passedCases: 0, failedCases: 1 });
    expect(result.passed).toBe(false);
  });

  it("marks a verdict mismatch as failed and as a regression when the baseline passed", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "fail" },
    ]);

    expect(result.outcomes[0]).toMatchObject({
      baselinePassed: true,
      candidatePassed: false,
      regressed: true,
      failedReason: "verdict_mismatch",
    });
    expect(result.regressions).toBe(1);
    expect(result.passed).toBe(false);
  });

  it("counts a candidate pass over a failed baseline as improvement, not regression", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "fail", candidateVerdict: "pass" },
    ]);

    expect(result.outcomes[0]).toMatchObject({
      baselinePassed: false,
      candidatePassed: true,
      regressed: false,
      failedReason: null,
    });
    expect(result.metrics).toEqual({ totalCases: 1, passedCases: 1, failedCases: 0 });
    expect(result.regressions).toBe(0);
    expect(result.passed).toBe(true);
  });

  it("throws on an empty case list (fail-closed)", () => {
    expect(() => computeReplayComparison([])).toThrow(/at least one case/i);
  });

  it("throws when caseId is empty after trim", () => {
    const input: ReplayCaseInput = { caseId: "   ", expectedVerdict: "pass", baselineVerdict: null, candidateVerdict: null };
    expect(() => computeReplayComparison([input])).toThrow(/caseId/i);
  });

  it("throws when expectedVerdict is empty after trim", () => {
    const input: ReplayCaseInput = { caseId: "c1", expectedVerdict: "  ", baselineVerdict: null, candidateVerdict: null };
    expect(() => computeReplayComparison([input])).toThrow(/expectedVerdict/i);
  });

  it("throws on duplicate caseId including trim-equal ids", () => {
    expect(() =>
      computeReplayComparison([
        { caseId: "c1", expectedVerdict: "pass", baselineVerdict: null, candidateVerdict: null },
        { caseId: " c1 ", expectedVerdict: "pass", baselineVerdict: null, candidateVerdict: null },
      ]),
    ).toThrow(/duplicate/i);
  });

  it("keeps the exact invariant passedCases + failedCases === totalCases on a mixed scenario", () => {
    const result = computeReplayComparison([
      { caseId: "pass", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "pass" },
      { caseId: "regression", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "fail" },
      { caseId: "still-failing", expectedVerdict: "pass", baselineVerdict: "fail", candidateVerdict: "fail" },
      { caseId: "improved", expectedVerdict: "pass", baselineVerdict: "fail", candidateVerdict: "pass" },
      { caseId: "error", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: null, candidateError: "boom" },
    ]);

    expect(result.metrics.totalCases).toBe(5);
    expect(result.metrics.passedCases).toBe(2);
    expect(result.metrics.failedCases).toBe(3);
    expect(result.metrics.passedCases + result.metrics.failedCases).toBe(result.metrics.totalCases);
    expect(result.regressions).toBe(2);
    expect(result.passed).toBe(false);
  });

  it("produces { regressions, metrics } that satisfies the quality.ts parseMeasuredReplayInput contract", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "fail" },
      { caseId: "c2", expectedVerdict: "pass", baselineVerdict: "fail", candidateVerdict: "pass" },
    ]);

    expect(Number.isInteger(result.regressions)).toBe(true);
    expect(result.regressions).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(result.metrics.totalCases)).toBe(true);
    expect(result.metrics.totalCases).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(result.metrics.passedCases)).toBe(true);
    expect(Number.isInteger(result.metrics.failedCases)).toBe(true);
    expect(result.metrics.passedCases + result.metrics.failedCases).toBe(result.metrics.totalCases);
  });

  it("builds a deterministic resultSummary with passed/failed/regression counts", () => {
    const result = computeReplayComparison([
      { caseId: "c1", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "pass" },
      { caseId: "c2", expectedVerdict: "pass", baselineVerdict: "pass", candidateVerdict: "fail" },
    ]);

    expect(result.resultSummary).toBe("Replay comparison: 1/2 passed, 1 failed, 1 regressions.");
  });
});
