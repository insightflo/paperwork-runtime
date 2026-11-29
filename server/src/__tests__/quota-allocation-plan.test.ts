import { describe, expect, it } from "vitest";
import {
  allocateWeightedQuotaShares,
  type QuotaShareResult,
} from "../services/quota-allocation-plan.js";

function sumAllocated(results: ReadonlyArray<QuotaShareResult>): number {
  return results.reduce((sum, result) => sum + result.allocatedTokens, 0);
}

describe("allocateWeightedQuotaShares", () => {
  it("returns an empty allocation plan for empty consumers", () => {
    expect(allocateWeightedQuotaShares(100, [])).toEqual([]);
  });

  it("returns zero allocations and zero percentages when total tokens is zero", () => {
    expect(
      allocateWeightedQuotaShares(0, [
        { id: "alpha", weight: 2 },
        { id: "beta", weight: 1, minGuaranteedTokens: 10 },
      ]),
    ).toEqual([
      { id: "alpha", allocatedTokens: 0, sharePct: 0 },
      { id: "beta", allocatedTokens: 0, sharePct: 0 },
    ]);
  });

  it("allocates exact proportional shares when no rounding remainder exists", () => {
    expect(
      allocateWeightedQuotaShares(100, [
        { id: "alpha", weight: 3 },
        { id: "beta", weight: 1 },
      ]),
    ).toEqual([
      { id: "alpha", allocatedTokens: 75, sharePct: 75 },
      { id: "beta", allocatedTokens: 25, sharePct: 25 },
    ]);
  });

  it("conserves the exact total by giving remainder tokens to descending weights", () => {
    const result = allocateWeightedQuotaShares(10, [
      { id: "gamma", weight: 2 },
      { id: "alpha", weight: 1 },
      { id: "beta", weight: 1 },
    ]);

    expect(result).toEqual([
      { id: "gamma", allocatedTokens: 6, sharePct: 60 },
      { id: "alpha", allocatedTokens: 2, sharePct: 20 },
      { id: "beta", allocatedTokens: 2, sharePct: 20 },
    ]);
    expect(sumAllocated(result)).toBe(10);
  });

  it("honors minimum guarantees before weighting the remaining tokens", () => {
    const result = allocateWeightedQuotaShares(100, [
      { id: "alpha", weight: 1, minGuaranteedTokens: 20 },
      { id: "beta", weight: 1, minGuaranteedTokens: 10 },
    ]);

    expect(result).toEqual([
      { id: "alpha", allocatedTokens: 55, sharePct: 55 },
      { id: "beta", allocatedTokens: 45, sharePct: 45 },
    ]);
    expect(sumAllocated(result)).toBe(100);
  });

  it("ignores minimum guarantees when their sum is impossible to satisfy", () => {
    const result = allocateWeightedQuotaShares(10, [
      { id: "alpha", weight: 1, minGuaranteedTokens: 8 },
      { id: "beta", weight: 1, minGuaranteedTokens: 7 },
    ]);

    expect(result).toEqual([
      { id: "alpha", allocatedTokens: 5, sharePct: 50 },
      { id: "beta", allocatedTokens: 5, sharePct: 50 },
    ]);
    expect(sumAllocated(result)).toBe(10);
  });

  it("breaks equal-weight remainder ties by ascending consumer id", () => {
    const result = allocateWeightedQuotaShares(5, [
      { id: "zulu", weight: 1 },
      { id: "alpha", weight: 1 },
      { id: "mike", weight: 1 },
    ]);

    expect(result).toEqual([
      { id: "zulu", allocatedTokens: 1, sharePct: 20 },
      { id: "alpha", allocatedTokens: 2, sharePct: 40 },
      { id: "mike", allocatedTokens: 2, sharePct: 40 },
    ]);
    expect(sumAllocated(result)).toBe(5);
  });

  it("rounds share percentages to one decimal place", () => {
    const result = allocateWeightedQuotaShares(3, [
      { id: "alpha", weight: 1 },
      { id: "beta", weight: 1 },
      { id: "gamma", weight: 1 },
    ]);

    expect(result.map((entry) => entry.sharePct)).toEqual([33.3, 33.3, 33.3]);
    expect(sumAllocated(result)).toBe(3);
  });

  it("sanitizes fractional totals, fractional minimums, and invalid weights", () => {
    const result = allocateWeightedQuotaShares(10.9, [
      { id: "negative", weight: -2 },
      { id: "positive", weight: 1.5 },
      { id: "fractional-min", weight: 0.5, minGuaranteedTokens: 2.9 },
    ]);

    expect(result).toEqual([
      { id: "negative", allocatedTokens: 0, sharePct: 0 },
      { id: "positive", allocatedTokens: 6, sharePct: 60 },
      { id: "fractional-min", allocatedTokens: 4, sharePct: 40 },
    ]);
    expect(sumAllocated(result)).toBe(10);
  });

  it("keeps allocations at zero when every consumer weight sanitizes to zero", () => {
    expect(
      allocateWeightedQuotaShares(10, [
        { id: "zero", weight: 0 },
        { id: "nan", weight: Number.NaN },
        { id: "infinite", weight: Number.POSITIVE_INFINITY },
      ]),
    ).toEqual([
      { id: "zero", allocatedTokens: 0, sharePct: 0 },
      { id: "nan", allocatedTokens: 0, sharePct: 0 },
      { id: "infinite", allocatedTokens: 0, sharePct: 0 },
    ]);
  });
});
