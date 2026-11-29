import { describe, expect, it } from "vitest";
import { evaluateCallCostGuardrail } from "../services/token-cost-guardrail.js";

describe("evaluateCallCostGuardrail", () => {
  it("allows zero-token calls", () => {
    expect(evaluateCallCostGuardrail({
      inputTokens: 0,
      outputTokens: 0,
      inputUsdPerMillion: 2,
      outputUsdPerMillion: 10,
      maxSingleCallUsd: 0.01,
    })).toEqual({
      estimatedUsd: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      allowed: true,
      overageUsd: 0,
    });
  });

  it("calculates normal uncached input and output cost", () => {
    expect(evaluateCallCostGuardrail({
      inputTokens: 100_000,
      outputTokens: 20_000,
      inputUsdPerMillion: 2,
      outputUsdPerMillion: 10,
      maxSingleCallUsd: 0.5,
    })).toEqual({
      estimatedUsd: 0.4,
      uncachedInputTokens: 100_000,
      cachedInputTokens: 0,
      allowed: true,
      overageUsd: 0,
    });
  });

  it("reduces cached input cost with the default discount and allows it under the cap", () => {
    expect(evaluateCallCostGuardrail({
      inputTokens: 100_000,
      outputTokens: 10_000,
      cachedInputTokens: 60_000,
      inputUsdPerMillion: 2,
      outputUsdPerMillion: 10,
      maxSingleCallUsd: 0.2,
    })).toEqual({
      estimatedUsd: 0.192,
      uncachedInputTokens: 40_000,
      cachedInputTokens: 60_000,
      allowed: true,
      overageUsd: 0,
    });
  });

  it("rejects over-cap calls with accurate overage", () => {
    expect(evaluateCallCostGuardrail({
      inputTokens: 100_000,
      outputTokens: 0,
      inputUsdPerMillion: 2,
      outputUsdPerMillion: 10,
      maxSingleCallUsd: 0.15,
    })).toEqual({
      estimatedUsd: 0.2,
      uncachedInputTokens: 100_000,
      cachedInputTokens: 0,
      allowed: false,
      overageUsd: 0.05,
    });
  });

  it("clamps cached input tokens to total input tokens", () => {
    expect(evaluateCallCostGuardrail({
      inputTokens: 50_000,
      outputTokens: 0,
      cachedInputTokens: 100_000,
      inputUsdPerMillion: 2,
      outputUsdPerMillion: 10,
      maxSingleCallUsd: 0.02,
    })).toEqual({
      estimatedUsd: 0.01,
      uncachedInputTokens: 0,
      cachedInputTokens: 50_000,
      allowed: true,
      overageUsd: 0,
    });
  });

  it("sanitizes negative and NaN numeric fields to non-negative finite values", () => {
    expect(evaluateCallCostGuardrail({
      inputTokens: Number.NaN,
      outputTokens: -10,
      cachedInputTokens: -5,
      inputUsdPerMillion: Number.NaN,
      outputUsdPerMillion: -4,
      cachedInputDiscountRatio: Number.NaN,
      maxSingleCallUsd: -1,
    })).toEqual({
      estimatedUsd: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      allowed: true,
      overageUsd: 0,
    });
  });
});
