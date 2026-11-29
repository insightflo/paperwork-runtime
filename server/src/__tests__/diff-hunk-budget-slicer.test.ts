import { describe, expect, it } from "vitest";
import { sliceUnifiedDiffByBudget } from "../services/diff-hunk-budget-slicer.js";

function newlineTerminated(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

describe("sliceUnifiedDiffByBudget", () => {
  it("returns an empty result for an empty diff", () => {
    expect(sliceUnifiedDiffByBudget("")).toEqual({
      diff: "",
      totalHunks: 0,
      keptHunks: 0,
      omittedHunks: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("leaves a small unified diff untouched", () => {
    const rawDiff = newlineTerminated([
      "diff --git a/small.ts b/small.ts",
      "--- a/small.ts",
      "+++ b/small.ts",
      "@@ -1 +1 @@",
      "-before",
      "+after",
    ]);

    expect(sliceUnifiedDiffByBudget(rawDiff)).toEqual({
      diff: rawDiff,
      totalHunks: 1,
      keptHunks: 1,
      omittedHunks: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("caps hunks per file and appends the omitted-marker line", () => {
    const rawDiff = newlineTerminated([
      "diff --git a/capped.ts b/capped.ts",
      "--- a/capped.ts",
      "+++ b/capped.ts",
      "@@ -1 +1 @@",
      "-firstBefore",
      "+firstAfter",
      "@@ -10 +10 @@",
      "-secondBefore",
      "+secondAfter",
    ]);
    const expectedDiff = newlineTerminated([
      "diff --git a/capped.ts b/capped.ts",
      "--- a/capped.ts",
      "+++ b/capped.ts",
      "@@ -1 +1 @@",
      "-firstBefore",
      "+firstAfter",
      "... (1 hunk(s) omitted)",
    ]);

    const result = sliceUnifiedDiffByBudget(rawDiff, { maxHunksPerFile: 1 });

    expect(result.diff).toBe(expectedDiff);
    expect(result.totalHunks).toBe(2);
    expect(result.keptHunks).toBe(1);
    expect(result.omittedHunks).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.charsSaved).toBe(rawDiff.length - expectedDiff.length);
  });

  it("applies the maxChars budget across multiple files", () => {
    const firstFile = [
      "diff --git a/first.ts b/first.ts",
      "--- a/first.ts",
      "+++ b/first.ts",
      "@@ -1 +1 @@",
      "-firstBefore",
      "+firstAfter",
    ];
    const secondHeader = [
      "diff --git a/second.ts b/second.ts",
      "--- a/second.ts",
      "+++ b/second.ts",
    ];
    const secondFirstHunk = [
      "@@ -1 +1 @@",
      "-secondBefore",
      "+secondAfter",
    ];
    const secondLargeHunk = [
      "@@ -20 +20 @@",
      `-${"x".repeat(80)}`,
      `+${"y".repeat(80)}`,
      " unchanged context",
    ];
    const marker = "... (1 hunk(s) omitted)";
    const keptLines = [...firstFile, ...secondHeader, ...secondFirstHunk, marker];
    const rawDiff = newlineTerminated([
      ...firstFile,
      ...secondHeader,
      ...secondFirstHunk,
      ...secondLargeHunk,
    ]);
    const expectedDiff = newlineTerminated(keptLines);
    const maxChars = expectedDiff.length;

    const result = sliceUnifiedDiffByBudget(rawDiff, { maxChars });

    expect(result.diff).toBe(expectedDiff);
    expect(result.diff.length).toBeLessThanOrEqual(maxChars);
    expect(result.diff).toContain("diff --git a/first.ts b/first.ts");
    expect(result.diff).toContain("diff --git a/second.ts b/second.ts");
    expect(result.diff).not.toContain("x".repeat(80));
    expect(result.totalHunks).toBe(3);
    expect(result.keptHunks).toBe(2);
    expect(result.omittedHunks).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.charsSaved).toBe(rawDiff.length - expectedDiff.length);
  });

  it("normalizes CRLF line endings before slicing", () => {
    const logicalLines = [
      "diff --git a/crlf.ts b/crlf.ts",
      "--- a/crlf.ts",
      "+++ b/crlf.ts",
      "@@ -1 +1 @@",
      "-before",
      "+after",
    ];
    const rawDiff = `${logicalLines.join("\r\n")}\r\n`;
    const normalizedDiff = newlineTerminated(logicalLines);

    const result = sliceUnifiedDiffByBudget(rawDiff);

    expect(result.diff).toBe(normalizedDiff);
    expect(result.diff).not.toContain("\r");
    expect(result.truncated).toBe(false);
    expect(result.charsSaved).toBe(rawDiff.length - normalizedDiff.length);
  });

  it("treats input without a diff --git header as one file section", () => {
    const rawDiff = newlineTerminated([
      "--- a/standalone.ts",
      "+++ b/standalone.ts",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      "@@ -10 +10 @@",
      "-secondBefore",
      "+secondAfter",
    ]);
    const expectedDiff = newlineTerminated([
      "--- a/standalone.ts",
      "+++ b/standalone.ts",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      "... (1 hunk(s) omitted)",
    ]);

    const result = sliceUnifiedDiffByBudget(rawDiff, { maxHunksPerFile: 1 });

    expect(result.diff).toBe(expectedDiff);
    expect(result.totalHunks).toBe(2);
    expect(result.keptHunks).toBe(1);
    expect(result.omittedHunks).toBe(1);
    expect(result.truncated).toBe(true);
  });

  it("falls back to the default maxChars for non-finite values", () => {
    const rawDiff = newlineTerminated([
      "diff --git a/safe.ts b/safe.ts",
      "--- a/safe.ts",
      "+++ b/safe.ts",
      "@@ -1 +1 @@",
      "-before",
      "+after",
    ]);

    for (const maxChars of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = sliceUnifiedDiffByBudget(rawDiff, { maxChars });
      expect(result.diff).toBe(rawDiff);
      expect(result.truncated).toBe(false);
    }
  });

  it("clamps negative maxChars to zero", () => {
    const rawDiff = newlineTerminated([
      "diff --git a/empty-result.ts b/empty-result.ts",
      "--- a/empty-result.ts",
      "+++ b/empty-result.ts",
      "@@ -1 +1 @@",
      "-before",
      "+after",
    ]);

    const result = sliceUnifiedDiffByBudget(rawDiff, { maxChars: -1 });

    expect(result.diff).toBe("");
    expect(result.totalHunks).toBe(1);
    expect(result.keptHunks).toBe(0);
    expect(result.omittedHunks).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.charsSaved).toBe(rawDiff.length);
  });

  it("ignores non-finite, non-positive, and non-integer maxHunksPerFile values", () => {
    const rawDiff = newlineTerminated([
      "diff --git a/two-hunks.ts b/two-hunks.ts",
      "--- a/two-hunks.ts",
      "+++ b/two-hunks.ts",
      "@@ -1 +1 @@",
      "-firstBefore",
      "+firstAfter",
      "@@ -10 +10 @@",
      "-secondBefore",
      "+secondAfter",
    ]);

    for (const maxHunksPerFile of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      const result = sliceUnifiedDiffByBudget(rawDiff, { maxHunksPerFile });
      expect(result.diff).toBe(rawDiff);
      expect(result.totalHunks).toBe(2);
      expect(result.keptHunks).toBe(2);
      expect(result.omittedHunks).toBe(0);
      expect(result.truncated).toBe(false);
    }
  });
});
