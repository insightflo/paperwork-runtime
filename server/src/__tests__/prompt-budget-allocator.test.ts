import { describe, expect, it } from "vitest";
import { allocatePromptSectionBudgets } from "../services/prompt-budget-allocator.js";

describe("allocatePromptSectionBudgets", () => {
  it("returns an empty allocation for empty specs", () => {
    expect(allocatePromptSectionBudgets(10, [])).toEqual({
      totalBudget: 10,
      allocatedTotal: 0,
      unallocatedTokens: 10,
      sections: [],
    });
  });

  it("allocates nothing for a zero budget and marks positive minimums as starved", () => {
    const result = allocatePromptSectionBudgets(0, [
      { name: "alpha", minTokens: 2, maxTokens: 5, weight: 1 },
      { name: "beta", minTokens: 0, maxTokens: 5, weight: 1 },
    ]);

    expect(result).toEqual({
      totalBudget: 0,
      allocatedTotal: 0,
      unallocatedTokens: 0,
      sections: [
        {
          name: "alpha",
          allocatedTokens: 0,
          cappedAtMax: false,
          starvedBelowMin: true,
        },
        {
          name: "beta",
          allocatedTokens: 0,
          cappedAtMax: false,
          starvedBelowMin: false,
        },
      ],
    });
  });

  it("allocates minimums greedily in input order and marks sections starved below min", () => {
    const result = allocatePromptSectionBudgets(5, [
      { name: "alpha", minTokens: 4, maxTokens: 10, weight: 1 },
      { name: "beta", minTokens: 3, maxTokens: 10, weight: 1 },
      { name: "gamma", minTokens: 2, maxTokens: 10, weight: 1 },
    ]);

    expect(result.sections).toEqual([
      {
        name: "alpha",
        allocatedTokens: 4,
        cappedAtMax: false,
        starvedBelowMin: false,
      },
      {
        name: "beta",
        allocatedTokens: 1,
        cappedAtMax: false,
        starvedBelowMin: true,
      },
      {
        name: "gamma",
        allocatedTokens: 0,
        cappedAtMax: false,
        starvedBelowMin: true,
      },
    ]);
    expect(result.allocatedTotal).toBe(5);
    expect(result.unallocatedTokens).toBe(0);
  });

  it("distributes proportionally and redistributes tokens capped at max", () => {
    const result = allocatePromptSectionBudgets(20, [
      { name: "alpha", minTokens: 0, maxTokens: 3, weight: 2 },
      { name: "beta", minTokens: 0, maxTokens: 20, weight: 2 },
      { name: "gamma", minTokens: 0, maxTokens: 20, weight: 1 },
    ]);

    expect(result.sections.map((section) => section.allocatedTokens)).toEqual([3, 12, 5]);
    expect(result.sections.map((section) => section.cappedAtMax)).toEqual([true, false, false]);
    expect(result.allocatedTotal).toBe(20);
    expect(result.unallocatedTokens).toBe(0);
  });

  it("redistributes cap excess before assigning rounding remainders", () => {
    const result = allocatePromptSectionBudgets(10, [
      { name: "alpha", minTokens: 0, maxTokens: 1, weight: 100 },
      { name: "beta", minTokens: 0, maxTokens: 20, weight: 2 },
      { name: "gamma", minTokens: 0, maxTokens: 20, weight: 1 },
    ]);

    expect(result.sections.map((section) => section.allocatedTokens)).toEqual([1, 6, 3]);
    expect(result.allocatedTotal).toBe(10);
    expect(result.unallocatedTokens).toBe(0);
  });

  it("breaks remainder ties by descending weight", () => {
    const result = allocatePromptSectionBudgets(7, [
      { name: "alpha", minTokens: 0, maxTokens: 10, weight: 2 },
      { name: "beta", minTokens: 0, maxTokens: 10, weight: 1 },
      { name: "gamma", minTokens: 0, maxTokens: 10, weight: 1 },
    ]);

    expect(result.sections.map((section) => section.allocatedTokens)).toEqual([4, 2, 1]);
    expect(result.allocatedTotal).toBe(7);
  });

  it("breaks equal-weight remainder ties by ascending name while preserving output order", () => {
    const result = allocatePromptSectionBudgets(2, [
      { name: "zeta", minTokens: 0, maxTokens: 5, weight: 1 },
      { name: "alpha", minTokens: 0, maxTokens: 5, weight: 1 },
      { name: "mid", minTokens: 0, maxTokens: 5, weight: 1 },
    ]);

    expect(result.sections.map((section) => section.name)).toEqual(["zeta", "alpha", "mid"]);
    expect(result.sections.map((section) => section.allocatedTokens)).toEqual([0, 1, 1]);
  });

  it("leaves surplus tokens unallocated when every weighted section hits max", () => {
    const result = allocatePromptSectionBudgets(20, [
      { name: "alpha", minTokens: 2, maxTokens: 4, weight: 1 },
      { name: "beta", minTokens: 1, maxTokens: 3, weight: 2 },
    ]);

    expect(result.sections).toEqual([
      {
        name: "alpha",
        allocatedTokens: 4,
        cappedAtMax: true,
        starvedBelowMin: false,
      },
      {
        name: "beta",
        allocatedTokens: 3,
        cappedAtMax: true,
        starvedBelowMin: false,
      },
    ]);
    expect(result.allocatedTotal).toBe(7);
    expect(result.unallocatedTokens).toBe(13);
  });

  it("sanitizes fractional, negative, infinite, and NaN inputs", () => {
    const result = allocatePromptSectionBudgets(10.9, [
      { name: "alpha", minTokens: -2, maxTokens: 3.9, weight: Number.NaN },
      { name: "beta", minTokens: 1.8, maxTokens: Number.POSITIVE_INFINITY, weight: 2.5 },
    ]);

    expect(result).toEqual({
      totalBudget: 10,
      allocatedTotal: 1,
      unallocatedTokens: 9,
      sections: [
        {
          name: "alpha",
          allocatedTokens: 0,
          cappedAtMax: false,
          starvedBelowMin: false,
        },
        {
          name: "beta",
          allocatedTokens: 1,
          cappedAtMax: true,
          starvedBelowMin: false,
        },
      ],
    });
    expect(allocatePromptSectionBudgets(Number.NaN, []).totalBudget).toBe(0);
    expect(allocatePromptSectionBudgets(-4, []).totalBudget).toBe(0);
  });
});
