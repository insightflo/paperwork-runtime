import { describe, expect, it } from "vitest";
import {
  forecastQuotaExhaustion,
  type QuotaBurnForecastInput,
} from "../services/quota-burn-forecast.js";

function input(overrides: Partial<QuotaBurnForecastInput>): QuotaBurnForecastInput {
  return {
    remainingTokens: 1_000,
    windowResetInMs: 300_000,
    recentSamples: [
      { tokens: 100, durationMs: 60_000 },
      { tokens: 200, durationMs: 120_000 },
    ],
    ...overrides,
  };
}

describe("forecastQuotaExhaustion", () => {
  it("returns no exhaustion estimate when there are zero samples", () => {
    const result = forecastQuotaExhaustion(input({ recentSamples: [] }));

    expect(result).toEqual({
      tokensPerMinute: 0,
      estimatedExhaustionMs: null,
      willExhaustBeforeReset: false,
      throttleAdvice: "none",
    });
  });

  it("forecasts a safe burn rate that does not exhaust before reset", () => {
    const result = forecastQuotaExhaustion(input({}));

    expect(result).toEqual({
      tokensPerMinute: 100,
      estimatedExhaustionMs: 600_000,
      willExhaustBeforeReset: false,
      throttleAdvice: "none",
    });
  });

  it("advises mild throttling when quota exhausts before reset but after half the window", () => {
    const result = forecastQuotaExhaustion(input({
      remainingTokens: 600,
      windowResetInMs: 600_000,
    }));

    expect(result).toEqual({
      tokensPerMinute: 100,
      estimatedExhaustionMs: 360_000,
      willExhaustBeforeReset: true,
      throttleAdvice: "mild",
    });
  });

  it("advises aggressive throttling when quota exhausts within half the reset window", () => {
    const result = forecastQuotaExhaustion(input({
      remainingTokens: 400,
      windowResetInMs: 600_000,
    }));

    expect(result).toEqual({
      tokensPerMinute: 100,
      estimatedExhaustionMs: 240_000,
      willExhaustBeforeReset: true,
      throttleAdvice: "aggressive",
    });
  });

  it("treats zero or negative remaining tokens as already exhausted", () => {
    for (const remainingTokens of [0, -100]) {
      const result = forecastQuotaExhaustion(input({ remainingTokens }));

      expect(result).toEqual({
        tokensPerMinute: 100,
        estimatedExhaustionMs: 0,
        willExhaustBeforeReset: true,
        throttleAdvice: "aggressive",
      });
    }
  });

  it("ignores samples with negative, zero, or NaN tokens or durations", () => {
    const result = forecastQuotaExhaustion(input({
      remainingTokens: 2_400,
      windowResetInMs: 1_200_000,
      recentSamples: [
        { tokens: -50, durationMs: 30_000 },
        { tokens: Number.NaN, durationMs: 30_000 },
        { tokens: 100, durationMs: -30_000 },
        { tokens: 100, durationMs: Number.NaN },
        { tokens: 0, durationMs: 30_000 },
        { tokens: 100, durationMs: 0 },
        { tokens: 120, durationMs: 60_000 },
      ],
    }));

    expect(result).toEqual({
      tokensPerMinute: 120,
      estimatedExhaustionMs: 1_200_000,
      willExhaustBeforeReset: false,
      throttleAdvice: "none",
    });
  });

  it("rounds tokens per minute to one decimal before estimating exhaustion", () => {
    const result = forecastQuotaExhaustion(input({
      remainingTokens: 100,
      windowResetInMs: 10_000_000,
      recentSamples: [{ tokens: 100, durationMs: 90_000 }],
    }));

    expect(result.tokensPerMinute).toBe(66.7);
    expect(result.estimatedExhaustionMs).toBe(89_955);
  });
});
