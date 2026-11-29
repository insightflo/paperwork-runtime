import { describe, expect, it } from "vitest";
import { computeTokenBurnRate } from "../services/token-burn-rate-tracker.js";

const EMPTY_SUMMARY = {
  sampleCount: 0,
  windowMs: 0,
  totalTokens: 0,
  totalCostUsd: 0,
  tokensPerMinute: 0,
  costPerMinuteUsd: 0,
  estimatedMinutesToExhaustion: null,
};

describe("computeTokenBurnRate", () => {
  it("returns a zero summary for empty input", () => {
    expect(computeTokenBurnRate([])).toEqual(EMPTY_SUMMARY);
  });

  it("drops samples with non-finite timestamps", () => {
    expect(computeTokenBurnRate([
      { timestampMs: Number.NaN, tokens: 100, costUsd: 1 },
      { timestampMs: Number.POSITIVE_INFINITY, tokens: 200, costUsd: 2 },
      { timestampMs: Number.NEGATIVE_INFINITY, tokens: 300, costUsd: 3 },
    ])).toEqual(EMPTY_SUMMARY);
  });

  it("returns zero rates and null exhaustion for a single sample", () => {
    expect(computeTokenBurnRate([
      { timestampMs: 1_000, tokens: 600, costUsd: 0.5 },
    ], { remainingBudgetTokens: 1_000 })).toEqual({
      sampleCount: 1,
      windowMs: 0,
      totalTokens: 600,
      totalCostUsd: 0.5,
      tokensPerMinute: 0,
      costPerMinuteUsd: 0,
      estimatedMinutesToExhaustion: null,
    });
  });

  it("sorts multi-sample input and computes burn rates and exhaustion", () => {
    expect(computeTokenBurnRate([
      { timestampMs: 60_000, tokens: 1_200, costUsd: 1.25 },
      { timestampMs: 0, tokens: 600, costUsd: 0.5 },
    ], { remainingBudgetTokens: 900 })).toEqual({
      sampleCount: 2,
      windowMs: 60_000,
      totalTokens: 1_800,
      totalCostUsd: 1.75,
      tokensPerMinute: 1_800,
      costPerMinuteUsd: 1.75,
      estimatedMinutesToExhaustion: 0.5,
    });
  });

  it("filters samples with an inclusive sliding window anchored to nowMs", () => {
    expect(computeTokenBurnRate([
      { timestampMs: 10_000, tokens: 999, costUsd: 9 },
      { timestampMs: 40_000, tokens: 100, costUsd: 0.25 },
      { timestampMs: 100_000, tokens: 300, costUsd: 0.75 },
    ], {
      windowMs: 60_000,
      nowMs: 100_000,
      remainingBudgetTokens: 800,
    })).toEqual({
      sampleCount: 2,
      windowMs: 60_000,
      totalTokens: 400,
      totalCostUsd: 1,
      tokensPerMinute: 400,
      costPerMinuteUsd: 1,
      estimatedMinutesToExhaustion: 2,
    });
  });

  it("uses the latest valid sample timestamp as the default window anchor", () => {
    const summary = computeTokenBurnRate([
      { timestampMs: 0, tokens: 999 },
      { timestampMs: 50_000, tokens: 200 },
      { timestampMs: 100_000, tokens: 200 },
    ], { windowMs: 60_000 });

    expect(summary.sampleCount).toBe(2);
    expect(summary.totalTokens).toBe(400);
    expect(summary.tokensPerMinute).toBe(400);
  });

  it("sanitizes negative, NaN, and infinite token and cost values to zero", () => {
    const summary = computeTokenBurnRate([
      { timestampMs: 0, tokens: -100, costUsd: Number.NEGATIVE_INFINITY },
      { timestampMs: 30_000, tokens: Number.NaN, costUsd: Number.NaN },
      { timestampMs: 60_000, tokens: Number.POSITIVE_INFINITY, costUsd: Number.POSITIVE_INFINITY },
      { timestampMs: 90_000, tokens: 300, costUsd: 0.75 },
    ]);

    expect(summary).toEqual({
      sampleCount: 4,
      windowMs: 90_000,
      totalTokens: 300,
      totalCostUsd: 0.75,
      tokensPerMinute: 200,
      costPerMinuteUsd: 0.5,
      estimatedMinutesToExhaustion: null,
    });
  });

  it("returns zero minutes to exhaustion when the remaining budget is zero", () => {
    const summary = computeTokenBurnRate([
      { timestampMs: 0, tokens: 300 },
      { timestampMs: 60_000, tokens: 300 },
    ], { remainingBudgetTokens: 0 });

    expect(summary.tokensPerMinute).toBe(600);
    expect(summary.estimatedMinutesToExhaustion).toBe(0);
  });

  it("returns null exhaustion for invalid or negative remaining budgets", () => {
    for (const remainingBudgetTokens of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const summary = computeTokenBurnRate([
        { timestampMs: 0, tokens: 300 },
        { timestampMs: 60_000, tokens: 300 },
      ], { remainingBudgetTokens });

      expect(summary.estimatedMinutesToExhaustion).toBeNull();
    }
  });
});
