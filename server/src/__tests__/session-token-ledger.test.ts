import { describe, expect, it } from "vitest";
import { summarizeSessionTokenLedger } from "../services/session-token-ledger.js";

describe("summarizeSessionTokenLedger", () => {
  it("returns a zeroed summary for empty turns", () => {
    expect(summarizeSessionTokenLedger([])).toEqual({
      turnCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCachedTokens: 0,
      totalTokens: 0,
      avgTokensPerTurn: 0,
      peakTurnIndex: null,
      peakTurnTokens: 0,
      cacheHitPct: 0,
    });
  });

  it("summarizes multi-turn totals and rounds average tokens per turn", () => {
    expect(
      summarizeSessionTokenLedger([
        { turnIndex: 0, inputTokens: 60, outputTokens: 40, cachedTokens: 30 },
        { turnIndex: 1, inputTokens: 20, outputTokens: 31, cachedTokens: 10 },
      ]),
    ).toEqual({
      turnCount: 2,
      totalInputTokens: 80,
      totalOutputTokens: 71,
      totalCachedTokens: 40,
      totalTokens: 151,
      avgTokensPerTurn: 75.5,
      peakTurnIndex: 0,
      peakTurnTokens: 100,
      cacheHitPct: 50,
    });
  });

  it("selects the lowest turnIndex when peak turn totals tie", () => {
    const summary = summarizeSessionTokenLedger([
      { turnIndex: 4, inputTokens: 60, outputTokens: 40 },
      { turnIndex: 2, inputTokens: 70, outputTokens: 30 },
      { turnIndex: 3, inputTokens: 20, outputTokens: 30 },
    ]);

    expect(summary.peakTurnIndex).toBe(2);
    expect(summary.peakTurnTokens).toBe(100);
  });

  it("clamps cached tokens to input tokens for each turn", () => {
    const summary = summarizeSessionTokenLedger([
      { turnIndex: 0, inputTokens: 50, outputTokens: 20, cachedTokens: 80 },
    ]);

    expect(summary.totalCachedTokens).toBe(50);
    expect(summary.cacheHitPct).toBe(100);
  });

  it("calculates cacheHitPct from clamped cached tokens with one decimal precision", () => {
    const summary = summarizeSessionTokenLedger([
      { turnIndex: 0, inputTokens: 3, outputTokens: 0, cachedTokens: 1 },
    ]);

    expect(summary.cacheHitPct).toBe(33.3);
  });

  it("sanitizes negative, NaN, infinite, and fractional token counts", () => {
    const summary = summarizeSessionTokenLedger([
      {
        turnIndex: 0,
        inputTokens: -10,
        outputTokens: Number.NaN,
        cachedTokens: Number.POSITIVE_INFINITY,
      },
      { turnIndex: 1, inputTokens: 10.9, outputTokens: 5.5, cachedTokens: -2 },
    ]);

    expect(summary).toEqual({
      turnCount: 2,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      totalCachedTokens: 0,
      totalTokens: 15,
      avgTokensPerTurn: 7.5,
      peakTurnIndex: 1,
      peakTurnTokens: 15,
      cacheHitPct: 0,
    });
  });
});
