import { describe, expect, it } from "vitest";
import {
  buildTokenSavingsReport,
  type TokenOptimizationSample,
} from "../services/token-savings-reporter.js";

describe("buildTokenSavingsReport", () => {
  it("returns an empty zeroed report for empty input", () => {
    expect(buildTokenSavingsReport([])).toEqual({
      totalBaselineTokens: 0,
      totalOptimizedTokens: 0,
      totalSavedTokens: 0,
      overallSavingsPct: 0,
      totalEstimatedSavedUsd: 0,
      byStrategy: [],
    });
  });

  it("aggregates repeated strategies and sorts by savings with a strategy tie-break", () => {
    const samples: TokenOptimizationSample[] = [
      { strategy: "zeta", baselineTokens: 1_000, optimizedTokens: 400 },
      { strategy: "alpha", baselineTokens: 1_000, optimizedTokens: 500 },
      { strategy: "beta", baselineTokens: 2_000, optimizedTokens: 500 },
      { strategy: " alpha ", baselineTokens: 300, optimizedTokens: 200 },
    ];

    expect(buildTokenSavingsReport(samples)).toEqual({
      totalBaselineTokens: 4_300,
      totalOptimizedTokens: 1_600,
      totalSavedTokens: 2_700,
      overallSavingsPct: 62.8,
      totalEstimatedSavedUsd: 0.0081,
      byStrategy: [
        {
          strategy: "beta",
          sampleCount: 1,
          baselineTokens: 2_000,
          optimizedTokens: 500,
          savedTokens: 1_500,
          savingsPct: 75,
          estimatedSavedUsd: 0.0045,
        },
        {
          strategy: "alpha",
          sampleCount: 2,
          baselineTokens: 1_300,
          optimizedTokens: 700,
          savedTokens: 600,
          savingsPct: 46.2,
          estimatedSavedUsd: 0.0018,
        },
        {
          strategy: "zeta",
          sampleCount: 1,
          baselineTokens: 1_000,
          optimizedTokens: 400,
          savedTokens: 600,
          savingsPct: 60,
          estimatedSavedUsd: 0.0018,
        },
      ],
    });
  });

  it("returns zero savings percent when the aggregated baseline is zero", () => {
    expect(buildTokenSavingsReport([
      { strategy: "empty", baselineTokens: 0, optimizedTokens: 200 },
      { strategy: "empty", baselineTokens: 0, optimizedTokens: 0 },
    ])).toEqual({
      totalBaselineTokens: 0,
      totalOptimizedTokens: 200,
      totalSavedTokens: 0,
      overallSavingsPct: 0,
      totalEstimatedSavedUsd: 0,
      byStrategy: [
        {
          strategy: "empty",
          sampleCount: 2,
          baselineTokens: 0,
          optimizedTokens: 200,
          savedTokens: 0,
          savingsPct: 0,
          estimatedSavedUsd: 0,
        },
      ],
    });
  });

  it("clamps saved tokens to zero when optimized tokens exceed baseline tokens", () => {
    expect(buildTokenSavingsReport([
      { strategy: "expanded", baselineTokens: 100, optimizedTokens: 250, usdPerMillionTokens: 10 },
    ])).toEqual({
      totalBaselineTokens: 100,
      totalOptimizedTokens: 250,
      totalSavedTokens: 0,
      overallSavingsPct: 0,
      totalEstimatedSavedUsd: 0,
      byStrategy: [
        {
          strategy: "expanded",
          sampleCount: 1,
          baselineTokens: 100,
          optimizedTokens: 250,
          savedTokens: 0,
          savingsPct: 0,
          estimatedSavedUsd: 0,
        },
      ],
    });
  });

  it("uses the default three USD per million tokens when no rate is provided", () => {
    expect(buildTokenSavingsReport([
      { strategy: "defaulted", baselineTokens: 1_000_000, optimizedTokens: 250_000 },
    ])).toMatchObject({
      totalSavedTokens: 750_000,
      totalEstimatedSavedUsd: 2.25,
      byStrategy: [
        {
          strategy: "defaulted",
          estimatedSavedUsd: 2.25,
        },
      ],
    });
  });

  it("uses custom sample rates and a custom fallback rate", () => {
    expect(buildTokenSavingsReport([
      { strategy: "fallback", baselineTokens: 1_000_000, optimizedTokens: 500_000 },
      { strategy: "custom", baselineTokens: 1_000_000, optimizedTokens: 0, usdPerMillionTokens: 7.5 },
    ], 2)).toEqual({
      totalBaselineTokens: 2_000_000,
      totalOptimizedTokens: 500_000,
      totalSavedTokens: 1_500_000,
      overallSavingsPct: 75,
      totalEstimatedSavedUsd: 8.5,
      byStrategy: [
        {
          strategy: "custom",
          sampleCount: 1,
          baselineTokens: 1_000_000,
          optimizedTokens: 0,
          savedTokens: 1_000_000,
          savingsPct: 100,
          estimatedSavedUsd: 7.5,
        },
        {
          strategy: "fallback",
          sampleCount: 1,
          baselineTokens: 1_000_000,
          optimizedTokens: 500_000,
          savedTokens: 500_000,
          savingsPct: 50,
          estimatedSavedUsd: 1,
        },
      ],
    });
  });

  it("rounds savings percent to one decimal and USD savings to four decimals", () => {
    expect(buildTokenSavingsReport([
      { strategy: "rounding", baselineTokens: 1_000, optimizedTokens: 667 },
    ]).byStrategy[0]).toMatchObject({
      savedTokens: 333,
      savingsPct: 33.3,
      estimatedSavedUsd: 0.001,
    });
  });

  it("sanitizes negative and NaN token counts and rates to zero", () => {
    expect(buildTokenSavingsReport([
      {
        strategy: "   ",
        baselineTokens: -100,
        optimizedTokens: Number.NaN,
        usdPerMillionTokens: 5,
      },
      {
        strategy: "negative-rate",
        baselineTokens: 1_000_000,
        optimizedTokens: 0,
        usdPerMillionTokens: -4,
      },
      {
        strategy: "nan-rate",
        baselineTokens: 1_000_000,
        optimizedTokens: 500_000,
        usdPerMillionTokens: Number.NaN,
      },
    ], Number.NaN)).toEqual({
      totalBaselineTokens: 2_000_000,
      totalOptimizedTokens: 500_000,
      totalSavedTokens: 1_500_000,
      overallSavingsPct: 75,
      totalEstimatedSavedUsd: 0,
      byStrategy: [
        {
          strategy: "negative-rate",
          sampleCount: 1,
          baselineTokens: 1_000_000,
          optimizedTokens: 0,
          savedTokens: 1_000_000,
          savingsPct: 100,
          estimatedSavedUsd: 0,
        },
        {
          strategy: "nan-rate",
          sampleCount: 1,
          baselineTokens: 1_000_000,
          optimizedTokens: 500_000,
          savedTokens: 500_000,
          savingsPct: 50,
          estimatedSavedUsd: 0,
        },
        {
          strategy: "unknown",
          sampleCount: 1,
          baselineTokens: 0,
          optimizedTokens: 0,
          savedTokens: 0,
          savingsPct: 0,
          estimatedSavedUsd: 0,
        },
      ],
    });
  });
});
