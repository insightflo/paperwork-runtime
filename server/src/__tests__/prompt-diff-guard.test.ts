import { describe, expect, it } from "vitest";
import {
  DEFAULT_BLOCK_GROWTH_PCT,
  DEFAULT_MIN_DELTA_CHARS,
  DEFAULT_WARN_GROWTH_PCT,
  evaluatePromptGrowthGuard,
} from "../services/prompt-diff-guard.js";

describe("evaluatePromptGrowthGuard", () => {
  it("returns ok for a zero baseline even when the current prompt is large", () => {
    const result = evaluatePromptGrowthGuard({ previousChars: 0, currentChars: 10000 });

    expect(result).toMatchObject({ verdict: "ok", deltaChars: 10000, growthPct: 0 });
    expect(result.reason).toContain("No previous prompt size");
  });

  it("returns ok for a shrinking prompt", () => {
    const result = evaluatePromptGrowthGuard({ previousChars: 10000, currentChars: 5000 });

    expect(result).toMatchObject({ verdict: "ok", deltaChars: -5000, growthPct: -50 });
    expect(result.reason).toContain("below the minimum delta");
  });

  it("returns ok when the growth delta is below the minimum delta", () => {
    const result = evaluatePromptGrowthGuard({ previousChars: 10000, currentChars: 13999 });

    expect(result).toMatchObject({ verdict: "ok", deltaChars: DEFAULT_MIN_DELTA_CHARS - 1, growthPct: 40 });
  });

  it("returns warn at the default warning threshold", () => {
    const result = evaluatePromptGrowthGuard({ previousChars: 8000, currentChars: 12000 });

    expect(result).toMatchObject({ verdict: "warn", deltaChars: 4000, growthPct: DEFAULT_WARN_GROWTH_PCT });
    expect(result.reason).toContain("warning threshold");
  });

  it("returns compact_required at the default blocking threshold", () => {
    const result = evaluatePromptGrowthGuard({ previousChars: 8000, currentChars: 20000 });

    expect(result).toMatchObject({
      verdict: "compact_required",
      deltaChars: 12000,
      growthPct: DEFAULT_BLOCK_GROWTH_PCT,
    });
    expect(result.reason).toContain("compaction threshold");
  });

  it("sanitizes negative and NaN prompt sizes to zero", () => {
    const nanResult = evaluatePromptGrowthGuard({ previousChars: -100, currentChars: Number.NaN });
    const negativeCurrentResult = evaluatePromptGrowthGuard({ previousChars: 5000, currentChars: -1 });

    expect(nanResult).toMatchObject({ verdict: "ok", deltaChars: 0, growthPct: 0 });
    expect(negativeCurrentResult).toMatchObject({ verdict: "ok", deltaChars: -5000, growthPct: -100 });
  });

  it("honors custom thresholds", () => {
    const result = evaluatePromptGrowthGuard({
      previousChars: 1000,
      currentChars: 1200,
      warnGrowthPct: 10,
      blockGrowthPct: 30,
      minDeltaChars: 100,
    });

    expect(result).toMatchObject({ verdict: "warn", deltaChars: 200, growthPct: 20 });
  });
});
