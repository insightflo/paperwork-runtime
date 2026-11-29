import { describe, expect, it } from "vitest";
import {
  splitPromptForPrefixCache,
  type PromptBlock,
} from "../services/prompt-cache-prefix-split.js";

function makeBlock(
  id: string,
  stability: PromptBlock["stability"],
  estimatedTokens = 100,
): PromptBlock {
  return {
    id,
    content: `${id} content`,
    stability,
    estimatedTokens,
  };
}

function blockIds(blocks: readonly PromptBlock[]): string[] {
  return blocks.map((block) => block.id);
}

describe("splitPromptForPrefixCache", () => {
  it("returns an empty ineligible split for empty blocks", () => {
    expect(splitPromptForPrefixCache([])).toEqual({
      cacheablePrefix: [],
      dynamicSuffix: [],
      prefixTokens: 0,
      suffixTokens: 0,
      cacheEligible: false,
      cacheHitRatioPotential: 0,
    });
  });

  it("reorders interleaved blocks by stability while preserving relative order", () => {
    const result = splitPromptForPrefixCache([
      makeBlock("ephemeral-1", "ephemeral", 10),
      makeBlock("session-1", "session", 20),
      makeBlock("static-1", "static", 30),
      makeBlock("ephemeral-2", "ephemeral", 40),
      makeBlock("session-2", "session", 50),
      makeBlock("static-2", "static", 60),
    ]);

    expect(blockIds(result.cacheablePrefix)).toEqual([
      "static-1",
      "static-2",
      "session-1",
      "session-2",
    ]);
    expect(blockIds(result.dynamicSuffix)).toEqual(["ephemeral-1", "ephemeral-2"]);
    expect(result.prefixTokens).toBe(160);
    expect(result.suffixTokens).toBe(50);
  });

  it("moves session blocks into the dynamic suffix when includeSessionInPrefix is false", () => {
    const result = splitPromptForPrefixCache([
      makeBlock("session-1", "session", 200),
      makeBlock("ephemeral-1", "ephemeral", 300),
      makeBlock("static-1", "static", 400),
      makeBlock("session-2", "session", 500),
    ], { includeSessionInPrefix: false });

    expect(blockIds(result.cacheablePrefix)).toEqual(["static-1"]);
    expect(blockIds(result.dynamicSuffix)).toEqual([
      "session-1",
      "session-2",
      "ephemeral-1",
    ]);
    expect(result.prefixTokens).toBe(400);
    expect(result.suffixTokens).toBe(1000);
  });

  it("applies the default and custom minCacheableTokens eligibility thresholds", () => {
    expect(splitPromptForPrefixCache([
      makeBlock("static-below-default", "static", 1023),
    ]).cacheEligible).toBe(false);

    expect(splitPromptForPrefixCache([
      makeBlock("static-at-default", "static", 1024),
    ]).cacheEligible).toBe(true);

    expect(splitPromptForPrefixCache([
      makeBlock("static-custom", "static", 10),
    ], { minCacheableTokens: 10 }).cacheEligible).toBe(true);

    expect(splitPromptForPrefixCache([
      makeBlock("ephemeral-only", "ephemeral", 2048),
    ], { minCacheableTokens: 0 }).cacheEligible).toBe(false);
  });

  it("calculates cacheHitRatioPotential as a rounded one-decimal percentage", () => {
    const result = splitPromptForPrefixCache([
      makeBlock("static", "static", 333),
      makeBlock("ephemeral", "ephemeral", 667),
    ]);

    expect(result.cacheHitRatioPotential).toBe(33.3);
  });

  it("sanitizes negative, fractional, NaN, and infinite token counts without mutating inputs", () => {
    const blocks = [
      makeBlock("static-negative", "static", -10.7),
      makeBlock("static-nan", "static", Number.NaN),
      makeBlock("static-fraction", "static", 10.9),
      makeBlock("ephemeral-infinite", "ephemeral", Number.POSITIVE_INFINITY),
    ];

    const result = splitPromptForPrefixCache(blocks, { minCacheableTokens: 0 });

    expect(result.cacheablePrefix.map((block) => block.estimatedTokens)).toEqual([0, 0, 10]);
    expect(result.dynamicSuffix.map((block) => block.estimatedTokens)).toEqual([0]);
    expect(result.prefixTokens).toBe(10);
    expect(result.suffixTokens).toBe(0);
    expect(blocks.map((block) => block.estimatedTokens)).toEqual([
      -10.7,
      Number.NaN,
      10.9,
      Number.POSITIVE_INFINITY,
    ]);
  });
});
