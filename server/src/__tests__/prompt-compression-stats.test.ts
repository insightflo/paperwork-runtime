import { describe, expect, it } from "vitest";
import {
  aggregatePromptCompressionStats,
  type CompressionEvent,
} from "../services/prompt-compression-stats.js";

describe("aggregatePromptCompressionStats", () => {
  it("returns a zeroed report for an empty list", () => {
    expect(aggregatePromptCompressionStats([])).toEqual({
      passCount: 0,
      totalBeforeChars: 0,
      totalAfterChars: 0,
      netSavedChars: 0,
      overallReductionPct: 0,
      effectivePassCount: 0,
      bestPass: null,
    });
  });

  it("aggregates multiple passes and selects the best pass", () => {
    const events: CompressionEvent[] = [
      { passName: "system", beforeChars: 1000, afterChars: 700 },
      { passName: "tools", beforeChars: 800, afterChars: 500 },
      { passName: "system", beforeChars: 700, afterChars: 600 },
    ];

    expect(aggregatePromptCompressionStats(events)).toEqual({
      passCount: 3,
      totalBeforeChars: 2500,
      totalAfterChars: 1800,
      netSavedChars: 700,
      overallReductionPct: 28,
      effectivePassCount: 3,
      bestPass: "system",
    });
  });

  it("breaks best-pass ties by ascending pass name", () => {
    const events: CompressionEvent[] = [
      { passName: "zeta", beforeChars: 100, afterChars: 50 },
      { passName: "alpha", beforeChars: 200, afterChars: 150 },
    ];

    expect(aggregatePromptCompressionStats(events).bestPass).toBe("alpha");
  });

  it("returns null bestPass when no event saves characters", () => {
    const events: CompressionEvent[] = [
      { passName: "system", beforeChars: 100, afterChars: 100 },
      { passName: "tools", beforeChars: 0, afterChars: 0 },
    ];

    expect(aggregatePromptCompressionStats(events)).toEqual({
      passCount: 2,
      totalBeforeChars: 100,
      totalAfterChars: 100,
      netSavedChars: 0,
      overallReductionPct: 0,
      effectivePassCount: 0,
      bestPass: null,
    });
  });

  it("clamps expansion events to zero saved chars per event", () => {
    const events: CompressionEvent[] = [
      { passName: "zeta", beforeChars: 100, afterChars: 150 },
      { passName: "zeta", beforeChars: 200, afterChars: 140 },
      { passName: "alpha", beforeChars: 100, afterChars: 50 },
    ];

    expect(aggregatePromptCompressionStats(events)).toMatchObject({
      passCount: 3,
      totalBeforeChars: 400,
      totalAfterChars: 340,
      netSavedChars: 60,
      overallReductionPct: 15,
      effectivePassCount: 2,
      bestPass: "zeta",
    });
  });

  it("sanitizes negative and NaN character counts", () => {
    const events: CompressionEvent[] = [
      { passName: "negative-before", beforeChars: -50, afterChars: 20 },
      { passName: "nan-before", beforeChars: Number.NaN, afterChars: 100 },
      { passName: "nan-after", beforeChars: 100, afterChars: Number.NaN },
    ];

    expect(aggregatePromptCompressionStats(events)).toEqual({
      passCount: 3,
      totalBeforeChars: 100,
      totalAfterChars: 120,
      netSavedChars: 0,
      overallReductionPct: 0,
      effectivePassCount: 1,
      bestPass: "nan-after",
    });
  });
});
