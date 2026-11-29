import { describe, expect, it } from "vitest";
import { sliceFilesWithinLineBudget } from "../services/context-slice-budget.js";

describe("sliceFilesWithinLineBudget", () => {
  it("returns no allocations for empty requests", () => {
    expect(sliceFilesWithinLineBudget([], 100)).toEqual([]);
  });

  it("expands focus lines by the requested context radius", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/focused.ts", totalLines: 100, focusLines: [20, 24] },
    ], 100, 3);

    expect(result).toEqual([
      {
        path: "src/focused.ts",
        startLine: 17,
        endLine: 27,
        allocatedLines: 11,
        truncated: false,
      },
    ]);
  });

  it("uses the default context radius when none is provided", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/default-radius.ts", totalLines: 20, focusLines: [10] },
    ], 100);

    expect(result).toEqual([
      {
        path: "src/default-radius.ts",
        startLine: 5,
        endLine: 15,
        allocatedLines: 11,
        truncated: false,
      },
    ]);
  });

  it("clamps focus windows to the file boundaries", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/boundary.ts", totalLines: 30, focusLines: [1, 28] },
    ], 100, 5);

    expect(result).toEqual([
      {
        path: "src/boundary.ts",
        startLine: 1,
        endLine: 30,
        allocatedLines: 30,
        truncated: false,
      },
    ]);
  });

  it("allocates greedily by descending priority with original-index tie breaks", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/first-high.ts", totalLines: 6, priority: 10 },
      { path: "src/low.ts", totalLines: 6, priority: 1 },
      { path: "src/second-high.ts", totalLines: 6, priority: 10 },
    ], 8);

    expect(result).toEqual([
      {
        path: "src/first-high.ts",
        startLine: 1,
        endLine: 6,
        allocatedLines: 6,
        truncated: false,
      },
      {
        path: "src/low.ts",
        startLine: 0,
        endLine: 0,
        allocatedLines: 0,
        truncated: true,
      },
      {
        path: "src/second-high.ts",
        startLine: 1,
        endLine: 2,
        allocatedLines: 2,
        truncated: true,
      },
    ]);
  });

  it("partially truncates the window that runs out of budget", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/first.ts", totalLines: 8, priority: 2 },
      { path: "src/second.ts", totalLines: 6, priority: 1 },
    ], 10);

    expect(result).toEqual([
      {
        path: "src/first.ts",
        startLine: 1,
        endLine: 8,
        allocatedLines: 8,
        truncated: false,
      },
      {
        path: "src/second.ts",
        startLine: 1,
        endLine: 2,
        allocatedLines: 2,
        truncated: true,
      },
    ]);
  });

  it("returns empty truncated allocations when the budget is zero", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/non-empty.ts", totalLines: 5 },
      { path: "src/empty.ts", totalLines: 0 },
    ], 0);

    expect(result).toEqual([
      {
        path: "src/non-empty.ts",
        startLine: 0,
        endLine: 0,
        allocatedLines: 0,
        truncated: true,
      },
      {
        path: "src/empty.ts",
        startLine: 0,
        endLine: 0,
        allocatedLines: 0,
        truncated: false,
      },
    ]);
  });

  it("preserves the original request order in the output", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/first-in-input.ts", totalLines: 2, priority: 0 },
      { path: "src/second-in-input.ts", totalLines: 2, priority: 10 },
      { path: "src/third-in-input.ts", totalLines: 2, priority: 5 },
    ], 100);

    expect(result.map((allocation) => allocation.path)).toEqual([
      "src/first-in-input.ts",
      "src/second-in-input.ts",
      "src/third-in-input.ts",
    ]);
  });

  it("sanitizes fractional budget, total line, and radius inputs", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/fractional.ts", totalLines: 8.9, focusLines: [4] },
    ], 3.9, 2.9);

    expect(result).toEqual([
      {
        path: "src/fractional.ts",
        startLine: 2,
        endLine: 4,
        allocatedLines: 3,
        truncated: true,
      },
    ]);
  });

  it("sanitizes negative and non-finite totals to zero lines", () => {
    const result = sliceFilesWithinLineBudget([
      { path: "src/negative.ts", totalLines: -5 },
      { path: "src/non-finite.ts", totalLines: Number.NaN },
    ], 10);

    expect(result).toEqual([
      {
        path: "src/negative.ts",
        startLine: 0,
        endLine: 0,
        allocatedLines: 0,
        truncated: false,
      },
      {
        path: "src/non-finite.ts",
        startLine: 0,
        endLine: 0,
        allocatedLines: 0,
        truncated: false,
      },
    ]);
  });
});
