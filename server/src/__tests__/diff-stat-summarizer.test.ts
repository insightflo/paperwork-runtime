import { describe, expect, it } from "vitest";
import { summarizeDiffStats } from "../services/diff-stat-summarizer.js";

describe("summarizeDiffStats", () => {
  it("summarizes an empty list", () => {
    expect(summarizeDiffStats([])).toEqual({
      totalFiles: 0,
      totalInsertions: 0,
      totalDeletions: 0,
      binaryFiles: 0,
      topFiles: [],
      omittedFilesCount: 0,
      summaryLine: "0 files changed, +0/-0",
    });
  });

  it("sorts files by churn descending and breaks ties by path ascending", () => {
    const summary = summarizeDiffStats([
      { path: "z-last.ts", insertions: 4, deletions: 1 },
      { path: "b-tie.ts", insertions: 2, deletions: 3 },
      { path: "a-tie.ts", insertions: 5, deletions: 0 },
      { path: "small.ts", insertions: 1, deletions: 0 },
    ]);

    expect(summary.topFiles.map((file) => file.path)).toEqual([
      "a-tie.ts",
      "b-tie.ts",
      "z-last.ts",
      "small.ts",
    ]);
  });

  it("caps topFiles at the floored maxTopFiles value and counts omitted files", () => {
    const summary = summarizeDiffStats([
      { path: "one.ts", insertions: 10, deletions: 0 },
      { path: "two.ts", insertions: 8, deletions: 0 },
      { path: "three.ts", insertions: 6, deletions: 0 },
      { path: "four.ts", insertions: 4, deletions: 0 },
    ], 2.9);

    expect(summary.topFiles.map((file) => file.path)).toEqual(["one.ts", "two.ts"]);
    expect(summary.omittedFilesCount).toBe(2);
  });

  it("counts binary files and includes them in summaryLine", () => {
    const summary = summarizeDiffStats([
      { path: "image.png", insertions: 0, deletions: 0, binary: true },
      { path: "archive.zip", insertions: 0, deletions: 0, binary: true },
      { path: "text.ts", insertions: 3, deletions: 2 },
    ]);

    expect(summary.binaryFiles).toBe(2);
    expect(summary.summaryLine).toBe("3 files changed, +3/-2 (2 binary)");
  });

  it("sanitizes negative, NaN, infinite, and fractional insertion/deletion counts", () => {
    const summary = summarizeDiffStats([
      { path: "negative.ts", insertions: -4, deletions: -2 },
      { path: "nan.ts", insertions: Number.NaN, deletions: Number.NaN },
      { path: "infinite.ts", insertions: Number.POSITIVE_INFINITY, deletions: Number.NEGATIVE_INFINITY },
      { path: "fractional.ts", insertions: 3.9, deletions: 2.1 },
    ]);

    expect(summary.totalInsertions).toBe(3);
    expect(summary.totalDeletions).toBe(2);
    expect(summary.topFiles.find((file) => file.path === "fractional.ts")).toMatchObject({
      insertions: 3,
      deletions: 2,
    });
    expect(summary.topFiles.find((file) => file.path === "negative.ts")).toMatchObject({
      insertions: 0,
      deletions: 0,
    });
    expect(summary.topFiles.find((file) => file.path === "nan.ts")).toMatchObject({
      insertions: 0,
      deletions: 0,
    });
    expect(summary.topFiles.find((file) => file.path === "infinite.ts")).toMatchObject({
      insertions: 0,
      deletions: 0,
    });
  });
});
