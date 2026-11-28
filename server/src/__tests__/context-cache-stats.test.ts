import { describe, expect, it } from "vitest";
import { analyzePromptCacheEfficiency } from "../services/context-cache-stats.js";

describe("analyzePromptCacheEfficiency", () => {
  it("returns a cold empty summary for empty samples", () => {
    expect(analyzePromptCacheEfficiency([])).toEqual({
      totalTurns: 0,
      uniqueKeys: 0,
      repeatKeyRatePct: 0,
      tokenCacheHitPct: 0,
      estimatedAvoidedTokens: 0,
      health: "cold",
    });
  });

  it("marks cache hit rates below 20 percent as cold", () => {
    const result = analyzePromptCacheEfficiency([
      { cacheKey: "alpha", inputTokens: 100, cachedInputTokens: 19 },
    ]);

    expect(result).toMatchObject({
      totalTurns: 1,
      uniqueKeys: 1,
      repeatKeyRatePct: 0,
      tokenCacheHitPct: 19,
      estimatedAvoidedTokens: 17,
      health: "cold",
    });
  });

  it("marks the 20 percent threshold as degraded", () => {
    const result = analyzePromptCacheEfficiency([
      { cacheKey: "alpha", inputTokens: 100, cachedInputTokens: 20 },
    ]);

    expect(result).toMatchObject({
      tokenCacheHitPct: 20,
      estimatedAvoidedTokens: 18,
      health: "degraded",
    });
  });

  it("marks the 50 percent threshold as good", () => {
    const result = analyzePromptCacheEfficiency([
      { cacheKey: "alpha", inputTokens: 200, cachedInputTokens: 100 },
    ]);

    expect(result).toMatchObject({
      tokenCacheHitPct: 50,
      estimatedAvoidedTokens: 90,
      health: "good",
    });
  });

  it("computes repeat key rate from distinct non-empty cache keys", () => {
    const result = analyzePromptCacheEfficiency([
      { cacheKey: "alpha", inputTokens: 10, cachedInputTokens: 0 },
      { cacheKey: "alpha", inputTokens: 10, cachedInputTokens: 0 },
      { cacheKey: "beta", inputTokens: 10, cachedInputTokens: 0 },
      { cacheKey: "", inputTokens: 10, cachedInputTokens: 0 },
    ]);

    expect(result).toMatchObject({
      totalTurns: 4,
      uniqueKeys: 2,
      repeatKeyRatePct: 50,
    });
  });

  it("clamps cached input tokens to the input token count", () => {
    const result = analyzePromptCacheEfficiency([
      { cacheKey: "alpha", inputTokens: 100, cachedInputTokens: 150 },
    ]);

    expect(result).toMatchObject({
      tokenCacheHitPct: 100,
      estimatedAvoidedTokens: 90,
      health: "good",
    });
  });

  it("sanitizes negative and NaN token counts to zero", () => {
    const result = analyzePromptCacheEfficiency([
      { cacheKey: "alpha", inputTokens: -100, cachedInputTokens: 50 },
      { cacheKey: "beta", inputTokens: Number.NaN, cachedInputTokens: 50 },
      { cacheKey: "gamma", inputTokens: 100, cachedInputTokens: -25 },
      { cacheKey: "delta", inputTokens: 100, cachedInputTokens: Number.NaN },
    ]);

    expect(result).toMatchObject({
      totalTurns: 4,
      tokenCacheHitPct: 0,
      estimatedAvoidedTokens: 0,
      health: "cold",
    });
  });
});
