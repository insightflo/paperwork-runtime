import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_DIFF_CHARS,
  isLowSignalDiffPath,
  selectDiffEntriesWithinBudget,
  type FileDiffEntry,
} from "../services/diff-hunk-budget.js";

describe("isLowSignalDiffPath", () => {
  it.each([
    "pnpm-lock.yaml",
    "Cargo.lock",
    "package-lock.json",
    "yarn.lock",
    "packages/api/pnpm-lock.yaml",
  ])("classifies %s as a lockfile", (filePath) => {
    expect(isLowSignalDiffPath(filePath)).toBe("lockfile");
  });

  it.each([
    "assets/app.min.js",
    "assets/app.min.css",
    "assets/app.js.map",
    "dist/bundle.js",
    "build/output.js",
    "packages/ui/dist/bundle.js",
    "packages/ui/build/output.js",
    "component.test.ts.snap",
  ])("classifies %s as generated", (filePath) => {
    expect(isLowSignalDiffPath(filePath)).toBe("generated");
  });

  it.each([
    "src/index.ts",
    "server/src/services/diff-hunk-budget.ts",
    "docs/building.md",
    "scripts/distill.ts",
  ])("keeps %s as a reviewable diff path", (filePath) => {
    expect(isLowSignalDiffPath(filePath)).toBeNull();
  });
});

describe("selectDiffEntriesWithinBudget", () => {
  it("returns an empty result for empty input", () => {
    expect(selectDiffEntriesWithinBudget([])).toEqual({
      included: [],
      skippedPaths: [],
      totalChars: 0,
    });
  });

  it("skips binary, lockfile, and generated entries before applying the budget", () => {
    const entries: FileDiffEntry[] = [
      { path: "image.png", diff: "binary diff", isBinary: true },
      { path: "pnpm-lock.yaml", diff: "x".repeat(20_000) },
      { path: "dist/bundle.js", diff: "x".repeat(20_000) },
      { path: "src/index.ts", diff: "small diff" },
    ];

    expect(selectDiffEntriesWithinBudget(entries)).toEqual({
      included: [entries[3]],
      skippedPaths: [
        { path: "image.png", reason: "binary" },
        { path: "pnpm-lock.yaml", reason: "lockfile" },
        { path: "dist/bundle.js", reason: "generated" },
      ],
      totalChars: entries[3].diff.length,
    });
  });

  it("uses the binary reason when a binary entry also has a low-signal path", () => {
    const result = selectDiffEntriesWithinBudget([
      { path: "dist/image.png", diff: "binary diff", isBinary: true },
    ]);

    expect(result.included).toEqual([]);
    expect(result.skippedPaths).toEqual([
      { path: "dist/image.png", reason: "binary" },
    ]);
    expect(result.totalChars).toBe(0);
  });

  it("enforces the budget inclusively without charging skipped entries", () => {
    const result = selectDiffEntriesWithinBudget([
      { path: "large.ts", diff: "x".repeat(11) },
      { path: "fits.ts", diff: "x".repeat(10) },
      { path: "lockfile/package-lock.json", diff: "x".repeat(100) },
    ], 10);

    expect(result.included.map((entry) => entry.path)).toEqual(["fits.ts"]);
    expect(result.skippedPaths).toEqual([
      { path: "large.ts", reason: "over_budget" },
      { path: "lockfile/package-lock.json", reason: "lockfile" },
    ]);
    expect(result.totalChars).toBe(10);
  });

  it("continues in input order after an over-budget entry when a later entry fits", () => {
    const result = selectDiffEntriesWithinBudget([
      { path: "first.ts", diff: "123456" },
      { path: "too-large.ts", diff: "12345" },
      { path: "last.ts", diff: "1234" },
    ], 10);

    expect(result.included.map((entry) => entry.path)).toEqual(["first.ts", "last.ts"]);
    expect(result.skippedPaths).toEqual([
      { path: "too-large.ts", reason: "over_budget" },
    ]);
    expect(result.totalChars).toBe(10);
  });

  it("preserves entry order for simultaneous include and skip decisions", () => {
    const entries: FileDiffEntry[] = [
      { path: "one.ts", diff: "1" },
      { path: "generated.min.js", diff: "ignored" },
      { path: "two.ts", diff: "2" },
      { path: "three.ts", diff: "333" },
      { path: "four.ts", diff: "4" },
    ];

    const result = selectDiffEntriesWithinBudget(entries, 4);

    expect(result.included.map((entry) => entry.path)).toEqual(["one.ts", "two.ts", "four.ts"]);
    expect(result.skippedPaths).toEqual([
      { path: "generated.min.js", reason: "generated" },
      { path: "three.ts", reason: "over_budget" },
    ]);
    expect(result.totalChars).toBe(3);
  });

  it("uses the default 12,000 character budget", () => {
    expect(DEFAULT_MAX_DIFF_CHARS).toBe(12_000);

    const result = selectDiffEntriesWithinBudget([
      { path: "inside.ts", diff: "x".repeat(DEFAULT_MAX_DIFF_CHARS) },
      { path: "outside.ts", diff: "x" },
    ]);

    expect(result.included.map((entry) => entry.path)).toEqual(["inside.ts"]);
    expect(result.skippedPaths).toEqual([
      { path: "outside.ts", reason: "over_budget" },
    ]);
    expect(result.totalChars).toBe(DEFAULT_MAX_DIFF_CHARS);
  });
});
