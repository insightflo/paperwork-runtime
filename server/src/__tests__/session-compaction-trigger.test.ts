import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMPACT_RATIO,
  DEFAULT_MIN_TURNS_BETWEEN_COMPACTIONS,
  evaluateSessionCompaction,
} from "../services/session-compaction-trigger.js";

describe("evaluateSessionCompaction", () => {
  it("does not compact below the default proactive threshold", () => {
    expect(evaluateSessionCompaction({
      currentContextTokens: 500,
      maxContextTokens: 1_000,
      turnsSinceLastCompaction: 6,
    })).toEqual({
      shouldCompact: false,
      utilizationPct: 50,
      urgency: "none",
      reason: "below_threshold",
    });
  });

  it("compacts proactively at the default threshold after the default cooldown", () => {
    expect(DEFAULT_COMPACT_RATIO).toBe(0.72);
    expect(DEFAULT_MIN_TURNS_BETWEEN_COMPACTIONS).toBe(6);
    expect(evaluateSessionCompaction({
      currentContextTokens: 720,
      maxContextTokens: 1_000,
      turnsSinceLastCompaction: 6,
    })).toEqual({
      shouldCompact: true,
      utilizationPct: 72,
      urgency: "proactive",
      reason: "proactive_threshold",
    });
  });

  it("suppresses proactive compaction while the cooldown is active", () => {
    expect(evaluateSessionCompaction({
      currentContextTokens: 800,
      maxContextTokens: 1_000,
      turnsSinceLastCompaction: 5,
    })).toEqual({
      shouldCompact: false,
      utilizationPct: 80,
      urgency: "none",
      reason: "cooldown_active",
    });
  });

  it("compacts immediately at ninety percent utilization even during cooldown", () => {
    expect(evaluateSessionCompaction({
      currentContextTokens: 900,
      maxContextTokens: 1_000,
      turnsSinceLastCompaction: 0,
    })).toEqual({
      shouldCompact: true,
      utilizationPct: 90,
      urgency: "urgent",
      reason: "urgent_overflow",
    });
  });

  it("compacts immediately for explicit overflow even below the proactive threshold", () => {
    expect(evaluateSessionCompaction({
      currentContextTokens: 100,
      maxContextTokens: 1_000,
      turnsSinceLastCompaction: 0,
      isUrgentOverflow: true,
    })).toEqual({
      shouldCompact: true,
      utilizationPct: 10,
      urgency: "urgent",
      reason: "urgent_overflow",
    });
  });

  it("honors custom proactive thresholds and cooldown lengths", () => {
    expect(evaluateSessionCompaction({
      currentContextTokens: 600,
      maxContextTokens: 1_000,
      turnsSinceLastCompaction: 2,
      compactRatio: 0.6,
      minTurnsBetweenCompactions: 2,
    })).toEqual({
      shouldCompact: true,
      utilizationPct: 60,
      urgency: "proactive",
      reason: "proactive_threshold",
    });
  });

  it("rounds utilization to one decimal place", () => {
    const decision = evaluateSessionCompaction({
      currentContextTokens: 721,
      maxContextTokens: 1_000,
      turnsSinceLastCompaction: 0,
    });

    expect(decision.utilizationPct).toBe(72.1);
  });

  it("sanitizes negative and NaN token counts", () => {
    for (const currentContextTokens of [-50, Number.NaN]) {
      expect(evaluateSessionCompaction({
        currentContextTokens,
        maxContextTokens: 1_000,
        turnsSinceLastCompaction: 6,
      })).toEqual({
        shouldCompact: false,
        utilizationPct: 0,
        urgency: "none",
        reason: "below_threshold",
      });
    }
  });

  it("sanitizes invalid maximum context tokens to the minimum positive bound", () => {
    for (const maxContextTokens of [0, -1_000, Number.NaN]) {
      const decision = evaluateSessionCompaction({
        currentContextTokens: 0.5,
        maxContextTokens,
        turnsSinceLastCompaction: 6,
      });

      expect(decision.utilizationPct).toBe(50);
    }
  });

  it("sanitizes negative and NaN turn counts without throwing", () => {
    for (const turnsSinceLastCompaction of [-2, Number.NaN]) {
      expect(evaluateSessionCompaction({
        currentContextTokens: 750,
        maxContextTokens: 1_000,
        turnsSinceLastCompaction,
      })).toEqual({
        shouldCompact: false,
        utilizationPct: 75,
        urgency: "none",
        reason: "cooldown_active",
      });
    }
  });
});
