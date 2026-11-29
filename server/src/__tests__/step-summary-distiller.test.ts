import { describe, expect, it } from "vitest";
import {
  distillCompletedStepSummaries,
  type CompletedStepDigestInput,
} from "../services/step-summary-distiller.js";

describe("distillCompletedStepSummaries", () => {
  it("returns an empty summary for empty input", () => {
    expect(distillCompletedStepSummaries([])).toEqual({
      markdown: "",
      includedStepIds: [],
      omittedStepIds: [],
      totalChars: 0,
    });
  });

  it("excludes skipped steps by default and reports them as omitted", () => {
    const steps: CompletedStepDigestInput[] = [
      { stepId: "prepare", status: "succeeded", outputText: "prepared" },
      { stepId: "skip-me", status: "skipped", outputText: "not run" },
      { stepId: "verify", status: "failed", outputText: "bad output" },
    ];

    const result = distillCompletedStepSummaries(steps);

    expect(result.markdown).toBe([
      "- [prepare] (succeeded) prepared",
      "- [verify] (failed) bad output",
    ].join("\n"));
    expect(result.includedStepIds).toEqual(["prepare", "verify"]);
    expect(result.omittedStepIds).toEqual(["skip-me"]);
    expect(result.totalChars).toBe(result.markdown.length);
  });

  it("includes skipped steps in original output order when includeSkipped is true", () => {
    const steps: CompletedStepDigestInput[] = [
      { stepId: "prepare", status: "succeeded", outputText: "prepared" },
      { stepId: "skip-me", status: "skipped", outputText: "not run" },
      { stepId: "verify", status: "failed", outputText: "bad output" },
    ];

    const result = distillCompletedStepSummaries(steps, { includeSkipped: true });

    expect(result.markdown).toBe([
      "- [prepare] (succeeded) prepared",
      "- [skip-me] (skipped) not run",
      "- [verify] (failed) bad output",
    ].join("\n"));
    expect(result.includedStepIds).toEqual(["prepare", "skip-me", "verify"]);
    expect(result.omittedStepIds).toEqual([]);
  });

  it("compacts whitespace, truncates each step, and appends artifact paths", () => {
    const result = distillCompletedStepSummaries([
      {
        stepId: "compress",
        status: "succeeded",
        outputText: "  abcdefghi\n jklmnopqr\tstuvwxyz  ",
        artifactPaths: ["dist/a.txt", "dist/b.txt"],
      },
    ], { maxCharsPerStep: 20 });

    expect(result.markdown).toBe(
      "- [compress] (succeeded) abcdefghi jklmnop... [artifacts: dist/a.txt, dist/b.txt]",
    );
    expect(result.includedStepIds).toEqual(["compress"]);
    expect(result.omittedStepIds).toEqual([]);
  });

  it("enforces the minimum per-step truncation limit", () => {
    const result = distillCompletedStepSummaries([
      {
        stepId: "minimum",
        status: "failed",
        outputText: "abcdefghijklmnopqrstuvwxyz",
      },
    ], { maxCharsPerStep: 4 });

    expect(result.markdown).toBe("- [minimum] (failed) abcdefg...");
  });

  it("prioritizes failed steps within maxTotalChars while emitting original order", () => {
    const successFirstLine = "- [success-first] (succeeded) alpha";
    const successSecondLine = "- [success-second] (succeeded) gamma";
    const failedLateLine = "- [failed-late] (failed) beta-result";
    const maxTotalChars = successFirstLine.length + 1 + successSecondLine.length;

    const result = distillCompletedStepSummaries([
      { stepId: "success-first", status: "succeeded", outputText: "alpha" },
      { stepId: "success-second", status: "succeeded", outputText: "gamma" },
      { stepId: "failed-late", status: "failed", outputText: "beta-result" },
    ], { maxTotalChars });

    expect(failedLateLine.length).toBe(successSecondLine.length);
    expect(result.markdown).toBe([
      successFirstLine,
      failedLateLine,
    ].join("\n"));
    expect(result.includedStepIds).toEqual(["success-first", "failed-late"]);
    expect(result.omittedStepIds).toEqual(["success-second"]);
    expect(result.totalChars).toBe(maxTotalChars);
  });

  it("omits every step when maxTotalChars is zero", () => {
    const result = distillCompletedStepSummaries([
      { stepId: "first", status: "failed", outputText: "failed" },
      { stepId: "second", status: "succeeded", outputText: "succeeded" },
    ], { maxTotalChars: 0 });

    expect(result.markdown).toBe("");
    expect(result.includedStepIds).toEqual([]);
    expect(result.omittedStepIds).toEqual(["first", "second"]);
    expect(result.totalChars).toBe(0);
  });
});
