import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUMMARY_MAX_CHARS,
  pruneCompletedStepOutputs,
  type CompletedStepOutput,
} from "../services/step-context-pruner.js";

function step(input: Partial<CompletedStepOutput> & { stepId: string }): CompletedStepOutput {
  return {
    status: "completed",
    output: "full output",
    ...input,
  };
}

describe("pruneCompletedStepOutputs", () => {
  it("preserves direct dependency outputs in full", () => {
    const output = "line one\nline two\nline three";
    const result = pruneCompletedStepOutputs([
      step({ stepId: "dependency", output }),
      step({ stepId: "context", output: "context output", oneLineSummary: "context summary" }),
    ], new Set(["dependency"]));

    expect(result.steps[0]).toEqual({
      stepId: "dependency",
      status: "completed",
      content: output,
      pruned: false,
      savedChars: 0,
    });
    expect(result.steps[1]).toMatchObject({
      stepId: "context",
      content: "context summary",
      pruned: true,
    });
    expect(result.prunedCount).toBe(1);
  });

  it("accepts direct dependencies as an array", () => {
    const result = pruneCompletedStepOutputs([
      step({ stepId: "keep", output: "keep me exactly" }),
    ], ["keep"]);

    expect(result.steps[0]).toMatchObject({
      content: "keep me exactly",
      pruned: false,
      savedChars: 0,
    });
    expect(result.prunedCount).toBe(0);
    expect(result.totalSavedChars).toBe(0);
  });

  it("uses a trimmed oneLineSummary for non-dependency steps", () => {
    const output = "x".repeat(240);
    const result = pruneCompletedStepOutputs([
      step({ stepId: "summarized", output, oneLineSummary: "  concise result  " }),
    ], []);

    expect(result.steps[0]).toEqual({
      stepId: "summarized",
      status: "completed",
      content: "concise result",
      pruned: true,
      savedChars: output.length - "concise result".length,
    });
    expect(result.totalSavedChars).toBe(output.length - "concise result".length);
  });

  it("falls back to the first non-empty output line collapsed to single spaces", () => {
    const result = pruneCompletedStepOutputs([
      step({
        stepId: "fallback",
        output: "\n   \t  \n  first   line\twith spaces  \nsecond line",
      }),
    ], []);

    expect(result.steps[0]?.content).toBe("first line with spaces");
    expect(result.steps[0]?.pruned).toBe(true);
  });

  it("truncates summaries to summaryMaxChars including the ellipsis", () => {
    const result = pruneCompletedStepOutputs([
      step({ stepId: "long", output: "alpha beta gamma delta" }),
    ], [], { summaryMaxChars: 12 });

    expect(result.steps[0]?.content).toBe("alpha bet...");
    expect(result.steps[0]?.content.length).toBe(12);
  });

  it("uses DEFAULT_SUMMARY_MAX_CHARS by default", () => {
    const result = pruneCompletedStepOutputs([
      step({ stepId: "long", output: "x".repeat(DEFAULT_SUMMARY_MAX_CHARS + 10) }),
    ], []);

    expect(result.steps[0]?.content.length).toBe(DEFAULT_SUMMARY_MAX_CHARS);
    expect(result.steps[0]?.content.endsWith("...")).toBe(true);
  });

  it("preserves original step ordering", () => {
    const result = pruneCompletedStepOutputs([
      step({ stepId: "third", output: "third output" }),
      step({ stepId: "first", output: "first output" }),
      step({ stepId: "second", output: "second output" }),
    ], ["first"]);

    expect(result.steps.map((entry) => entry.stepId)).toEqual(["third", "first", "second"]);
  });

  it("returns an empty result for empty input", () => {
    expect(pruneCompletedStepOutputs([], [])).toEqual({
      steps: [],
      prunedCount: 0,
      totalSavedChars: 0,
    });
  });
});
