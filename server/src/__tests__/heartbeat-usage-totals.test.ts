import { describe, expect, it } from "vitest";
import { normalizeUsageTotals, readRawUsageTotals, deriveNormalizedUsageDelta, resolveSessionRotationTokenTrigger } from "../services/heartbeat-usage-totals.js";

describe("heartbeat usage totals", () => {
  it("normalizes usage and reads legacy or raw token fields", () => {
    expect(normalizeUsageTotals({ inputTokens: 10.8, cachedInputTokens: -2, outputTokens: 3 })).toEqual({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 3 });
    expect(readRawUsageTotals({ rawInputTokens: 4, inputTokens: 9, outputTokens: 2 })).toEqual({ inputTokens: 4, cachedInputTokens: 0, outputTokens: 2 });
    expect(readRawUsageTotals({})).toBeNull();
  });

  it("preserves per-turn context fields through normalization and raw usage reads", () => {
    const normalized = normalizeUsageTotals({
      inputTokens: 10.8,
      cachedInputTokens: 20.1,
      outputTokens: 3,
      peakTurnContextTokens: 30.9,
      lastTurnContextTokens: 25.7,
    });
    expect(normalized).toEqual({
      inputTokens: 10,
      cachedInputTokens: 20,
      outputTokens: 3,
      peakTurnContextTokens: 30,
      lastTurnContextTokens: 25,
    });
    expect(readRawUsageTotals({
      rawInputTokens: 10,
      rawCachedInputTokens: 20,
      rawOutputTokens: 3,
      peakTurnContextTokens: 30,
      lastTurnContextTokens: 25,
    })).toEqual(normalized);
  });

  it("does not trigger the 300K rotation for a flat 15-turn run with only 20K context per turn", () => {
    expect(resolveSessionRotationTokenTrigger({
      inputTokens: 0,
      cachedInputTokens: 300_000,
      outputTokens: 15,
      peakTurnContextTokens: 20_000,
      lastTurnContextTokens: 20_000,
    }, 300_000)).toBeNull();
  });

  it("triggers the 300K rotation when one turn's actual context crosses the threshold", () => {
    expect(resolveSessionRotationTokenTrigger({
      inputTokens: 160_000,
      cachedInputTokens: 150_000,
      outputTokens: 1,
      peakTurnContextTokens: 310_000,
      lastTurnContextTokens: 310_000,
    }, 300_000)).toEqual({ source: "turn_context", tokens: 310_000 });
  });

  it("uses peak turn context when last turn context is absent", () => {
    expect(resolveSessionRotationTokenTrigger({
      inputTokens: 160_000,
      cachedInputTokens: 150_000,
      outputTokens: 1,
      peakTurnContextTokens: 310_000,
    }, 300_000)).toEqual({ source: "turn_context", tokens: 310_000 });
  });

  it("keeps the legacy cumulative cached-input fallback when no per-turn context fields exist", () => {
    expect(resolveSessionRotationTokenTrigger({
      inputTokens: 0,
      cachedInputTokens: 300_000,
      outputTokens: 15,
    }, 300_000)).toEqual({ source: "cached_input", tokens: 300_000 });
  });

  it("keeps the legacy cumulative raw-input fallback when no per-turn context fields exist", () => {
    expect(resolveSessionRotationTokenTrigger({
      inputTokens: 300_000,
      cachedInputTokens: 0,
      outputTokens: 15,
    }, 300_000)).toEqual({ source: "raw_input", tokens: 300_000 });
  });
  it("uses the new cumulative count after a counter resets", () => {
    expect(deriveNormalizedUsageDelta({ inputTokens: 3, cachedInputTokens: 8, outputTokens: 7 }, { inputTokens: 9, cachedInputTokens: 5, outputTokens: 7 })).toEqual({ inputTokens: 3, cachedInputTokens: 3, outputTokens: 0 });
  });
});
