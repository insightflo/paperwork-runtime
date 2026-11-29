import { describe, expect, it } from "vitest";
import { estimateRunTokenCostUsd } from "../services/provider-cost-estimator.js";

describe("estimateRunTokenCostUsd", () => {
  it("returns zero cost for devin_local runs", () => {
    expect(estimateRunTokenCostUsd({
      adapterType: "devin_local",
      model: "swe-2-flash-high",
      inputTokens: 2_000_000,
      cachedInputTokens: 500_000,
      outputTokens: 250_000,
    })).toEqual({
      totalUsd: 0,
      uncachedInputUsd: 0,
      cachedInputUsd: 0,
      outputUsd: 0,
      cacheSavingsUsd: 0,
      isFreeLocal: true,
    });
  });

  it("computes cache-hit input cost and savings for a paid model", () => {
    expect(estimateRunTokenCostUsd({
      adapterType: "codex_local",
      model: "gpt-5.4-mini",
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      outputTokens: 100_000,
    })).toEqual({
      totalUsd: 0.93,
      uncachedInputUsd: 0.45,
      cachedInputUsd: 0.03,
      outputUsd: 0.45,
      cacheSavingsUsd: 0.27,
      isFreeLocal: false,
    });
  });

  it("computes exact cache savings for a non-90% cache discount", () => {
    expect(estimateRunTokenCostUsd({
      adapterType: "codex_local",
      model: "gpt-6.2-astra",
      inputTokens: 1_000_000,
      cachedInputTokens: 500_000,
      outputTokens: 0,
    })).toEqual({
      totalUsd: 4.2,
      uncachedInputUsd: 4,
      cachedInputUsd: 0.2,
      outputUsd: 0,
      cacheSavingsUsd: 3.8,
      isFreeLocal: false,
    });
  });

  it("clamps cached input tokens to the sanitized input token count", () => {
    expect(estimateRunTokenCostUsd({
      adapterType: "codex_local",
      model: "gpt-5.4-nano",
      inputTokens: 100_000,
      cachedInputTokens: 250_000,
      outputTokens: 0,
    })).toEqual({
      totalUsd: 0.002,
      uncachedInputUsd: 0,
      cachedInputUsd: 0.002,
      outputUsd: 0,
      cacheSavingsUsd: 0.018,
      isFreeLocal: false,
    });
  });

  it("uses known model rates instead of the conservative fallback rate", () => {
    const known = estimateRunTokenCostUsd({
      adapterType: "claude_local",
      model: "claude-sonnet-4-6",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
    });
    const fallback = estimateRunTokenCostUsd({
      adapterType: "future_api",
      model: "unknown-custom-llm",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
    });

    expect(known).toEqual({
      totalUsd: 10.5,
      uncachedInputUsd: 3,
      cachedInputUsd: 0,
      outputUsd: 7.5,
      cacheSavingsUsd: 0,
      isFreeLocal: false,
    });
    expect(fallback).toEqual({
      totalUsd: 28,
      uncachedInputUsd: 8,
      cachedInputUsd: 0,
      outputUsd: 20,
      cacheSavingsUsd: 0,
      isFreeLocal: false,
    });
    expect(fallback.totalUsd).toBeGreaterThan(known.totalUsd);
  });

  it("resolves provider-prefixed frontier model ids", () => {
    expect(estimateRunTokenCostUsd({
      adapterType: "pi_local",
      model: "openai/gpt-5.6-terra",
      inputTokens: 500_000,
      cachedInputTokens: 100_000,
      outputTokens: 50_000,
    })).toEqual({
      totalUsd: 2.64,
      uncachedInputUsd: 1.6,
      cachedInputUsd: 0.04,
      outputUsd: 1,
      cacheSavingsUsd: 0.36,
      isFreeLocal: false,
    });
  });

  it.each([
    ["claude-opus-4-8", 30],
    ["claude-sonnet-4-6", 18],
    ["claude-haiku-4-5-20251001", 6],
  ] as const)("matches Claude model family rate for %s", (model, totalUsd) => {
    expect(estimateRunTokenCostUsd({
      adapterType: "claude_local",
      model,
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    }).totalUsd).toBe(totalUsd);
  });

  it("rounds USD fields to six decimal places", () => {
    expect(estimateRunTokenCostUsd({
      adapterType: "codex_local",
      model: "gpt-5.4-mini",
      inputTokens: 0,
      outputTokens: 333,
    })).toMatchObject({
      totalUsd: 0.001499,
      outputUsd: 0.001499,
    });
  });

  it("sanitizes negative and NaN token counts to zero", () => {
    const zeroEstimate = {
      totalUsd: 0,
      uncachedInputUsd: 0,
      cachedInputUsd: 0,
      outputUsd: 0,
      cacheSavingsUsd: 0,
      isFreeLocal: false,
    };

    expect(estimateRunTokenCostUsd({
      adapterType: "codex_local",
      model: "gpt-5.4-mini",
      inputTokens: -1_000,
      cachedInputTokens: Number.NaN,
      outputTokens: -500,
    })).toEqual(zeroEstimate);
    expect(estimateRunTokenCostUsd({
      adapterType: "codex_local",
      model: "gpt-5.4-mini",
      inputTokens: Number.NaN,
      cachedInputTokens: 1_000,
      outputTokens: Number.NaN,
    })).toEqual(zeroEstimate);
  });
});
