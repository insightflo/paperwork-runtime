import { describe, expect, it } from "vitest";
import {
  evaluatePromptCostAcrossTiers,
  type PromptCostTier,
} from "../services/prompt-cost-budget.js";

describe("evaluatePromptCostAcrossTiers", () => {
  it("returns an empty result for empty tiers", () => {
    expect(evaluatePromptCostAcrossTiers(1_000, 500, 1, [])).toEqual([]);
  });

  it("preserves tier order and distinguishes fitting, context overflow, and budget overflow", () => {
    const tiers: PromptCostTier[] = [
      {
        model: "fits",
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
        maxContextTokens: 10_000,
      },
      {
        model: "context-exceeded",
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
        maxContextTokens: 2_999,
      },
      {
        model: "budget-exceeded",
        inputUsdPerMillion: 100,
        outputUsdPerMillion: 100,
        maxContextTokens: 10_000,
      },
    ];

    const results = evaluatePromptCostAcrossTiers(2_000, 1_000, 0.01, tiers);

    expect(results.map((result) => result.model)).toEqual([
      "fits",
      "context-exceeded",
      "budget-exceeded",
    ]);
    expect(results[0]).toMatchObject({
      fitsContext: true,
      fitsBudget: true,
      estimatedCostUsd: 0.004,
    });
    expect(results[1]).toMatchObject({
      fitsContext: false,
      fitsBudget: true,
      estimatedCostUsd: 0.004,
    });
    expect(results[2]).toMatchObject({
      fitsContext: true,
      fitsBudget: false,
      estimatedCostUsd: 0.3,
    });
  });

  it("calculates maxAffordableOutputTokens and caps it at the remaining context", () => {
    const tiers: PromptCostTier[] = [
      {
        model: "input-cost-aware",
        inputUsdPerMillion: 250,
        outputUsdPerMillion: 0.5,
        maxContextTokens: 1_000_000,
      },
      {
        model: "context-capped",
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 1,
        maxContextTokens: 2_000,
      },
    ];

    const results = evaluatePromptCostAcrossTiers(1_000, 0, 0.5, tiers);

    expect(results[0]).toMatchObject({
      estimatedCostUsd: 0.25,
      fitsBudget: true,
      maxAffordableOutputTokens: 500_000,
    });
    expect(results[1]).toMatchObject({
      estimatedCostUsd: 0,
      fitsBudget: true,
      maxAffordableOutputTokens: 1_000,
    });
  });

  it("uses remaining context as affordable output when the output rate is zero", () => {
    const results = evaluatePromptCostAcrossTiers(2_500, 100, 0, [
      {
        model: "free-output",
        inputUsdPerMillion: 100,
        outputUsdPerMillion: 0,
        maxContextTokens: 4_000,
      },
    ]);

    expect(results[0]).toMatchObject({
      fitsContext: true,
      fitsBudget: false,
      estimatedCostUsd: 0.25,
      maxAffordableOutputTokens: 1_500,
    });
  });

  it("sanitizes negative, NaN, and non-finite inputs and tier values", () => {
    const results = evaluatePromptCostAcrossTiers(-100, Number.NaN, -0.5, [
      {
        model: "sanitized",
        inputUsdPerMillion: Number.NaN,
        outputUsdPerMillion: -4,
        maxContextTokens: Number.POSITIVE_INFINITY,
      },
    ]);

    expect(results[0]).toEqual({
      model: "sanitized",
      fitsContext: true,
      fitsBudget: true,
      estimatedCostUsd: 0,
      maxAffordableOutputTokens: 0,
    });
  });
});
