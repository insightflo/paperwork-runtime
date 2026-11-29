import { describe, expect, it } from "vitest";
import { compactFilePathList } from "../services/file-tree-budget-compactor.js";

describe("compactFilePathList", () => {
  it("returns an empty result for empty input", () => {
    expect(compactFilePathList([])).toEqual({
      lines: [],
      totalPaths: 0,
      keptPaths: 0,
      omittedPaths: 0,
      truncated: false,
    });
  });

  it("leaves a small path list untouched", () => {
    const paths = [
      "README.md",
      "server/src/index.ts",
      "server/src/services/companies.ts",
    ];

    expect(compactFilePathList(paths)).toEqual({
      lines: paths,
      totalPaths: 3,
      keptPaths: 3,
      omittedPaths: 0,
      truncated: false,
    });
  });

  it("normalizes relative and Windows paths and deduplicates in first-seen order", () => {
    const result = compactFilePathList([
      "./server\\src\\index.ts",
      "/server/src/index.ts/",
      "server/src/index.ts",
      "./README.md",
      "",
      "/",
    ]);

    expect(result).toEqual({
      lines: ["server/src/index.ts", "README.md"],
      totalPaths: 2,
      keptPaths: 2,
      omittedPaths: 0,
      truncated: false,
    });
  });

  it("collapses paths deeper than maxDepth under their depth prefix", () => {
    const result = compactFilePathList([
      "a/b/c/d/one.ts",
      "a/b/c/d/two.ts",
      "a/b/c/kept.ts",
    ], { maxDepth: 4, maxEntriesPerDir: 10, maxTotalLines: 20 });

    expect(result).toEqual({
      lines: [
        "a/b/c/d/... (+2 deep files)",
        "a/b/c/kept.ts",
      ],
      totalPaths: 3,
      keptPaths: 1,
      omittedPaths: 2,
      truncated: true,
    });
  });

  it("keeps maxEntriesPerDir per directory and summarizes overflow", () => {
    const result = compactFilePathList([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
      "src/d.ts",
      "other/z.ts",
    ], { maxDepth: 5, maxEntriesPerDir: 2, maxTotalLines: 20 });

    expect(result).toEqual({
      lines: [
        "src/a.ts",
        "src/b.ts",
        "src/... (+2 more)",
        "other/z.ts",
      ],
      totalPaths: 5,
      keptPaths: 3,
      omittedPaths: 2,
      truncated: true,
    });
  });

  it("uses the dot directory marker for root-level overflow", () => {
    const result = compactFilePathList([
      "a.ts",
      "b.ts",
      "c.ts",
    ], { maxEntriesPerDir: 2, maxTotalLines: 10 });

    expect(result.lines).toEqual([
      "a.ts",
      "b.ts",
      "./... (+1 more)",
    ]);
    expect(result.omittedPaths).toBe(1);
  });

  it("enforces the global maxTotalLines cap with an omitted paths marker", () => {
    const result = compactFilePathList([
      "a.ts",
      "b.ts",
      "c.ts",
      "d.ts",
      "e.ts",
    ], { maxDepth: 5, maxEntriesPerDir: 10, maxTotalLines: 3 });

    expect(result).toEqual({
      lines: [
        "a.ts",
        "b.ts",
        "... (+3 more paths omitted)",
      ],
      totalPaths: 5,
      keptPaths: 2,
      omittedPaths: 3,
      truncated: true,
    });
  });

  it("sanitizes negative maxDepth values to one", () => {
    const result = compactFilePathList([
      "root.ts",
      "dir/file.ts",
    ], { maxDepth: -2, maxEntriesPerDir: 10, maxTotalLines: 10 });

    expect(result).toEqual({
      lines: [
        "root.ts",
        "dir/... (+1 deep files)",
      ],
      totalPaths: 2,
      keptPaths: 1,
      omittedPaths: 1,
      truncated: true,
    });
  });

  it("sanitizes NaN and infinite maxEntriesPerDir values to one", () => {
    for (const maxEntriesPerDir of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = compactFilePathList([
        "src/a.ts",
        "src/b.ts",
      ], { maxEntriesPerDir, maxTotalLines: 10 });

      expect(result.lines).toEqual([
        "src/a.ts",
        "src/... (+1 more)",
      ]);
      expect(result.keptPaths).toBe(1);
      expect(result.omittedPaths).toBe(1);
    }
  });

  it("sanitizes negative and non-finite maxTotalLines values to one", () => {
    for (const maxTotalLines of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = compactFilePathList([
        "a.ts",
        "b.ts",
      ], { maxEntriesPerDir: 10, maxTotalLines });

      expect(result).toEqual({
        lines: ["... (+2 more paths omitted)"],
        totalPaths: 2,
        keptPaths: 0,
        omittedPaths: 2,
        truncated: true,
      });
    }
  });
});
