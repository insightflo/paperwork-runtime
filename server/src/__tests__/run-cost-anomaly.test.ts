import { describe, expect, it } from "vitest";
import {
  DEFAULT_CRITICAL_MULTIPLIER,
  DEFAULT_MIN_BASELINE_SAMPLES,
  DEFAULT_WARN_MULTIPLIER,
  detectRunCostAnomaly,
} from "../services/run-cost-anomaly.js";

describe("run cost anomaly detector", () => {
  it("exports deterministic default thresholds", () => {
    expect(DEFAULT_WARN_MULTIPLIER).toBe(2.0);
    expect(DEFAULT_CRITICAL_MULTIPLIER).toBe(3.5);
    expect(DEFAULT_MIN_BASELINE_SAMPLES).toBe(3);
  });

  it("returns null baseline fields when there are insufficient baseline samples", () => {
    expect(detectRunCostAnomaly({
      currentTokens: 1_000,
      recentBaselineTokens: [100, 200],
    })).toEqual({
      severity: "normal",
      ratioToMedian: null,
      medianBaselineTokens: null,
      reasons: [],
    });
  });

  it("keeps token usage below the warn threshold normal", () => {
    expect(detectRunCostAnomaly({
      currentTokens: 199,
      recentBaselineTokens: [100, 100, 100],
    })).toEqual({
      severity: "normal",
      ratioToMedian: 1.99,
      medianBaselineTokens: 100,
      reasons: [],
    });
  });

  it("marks token usage at the warn multiplier as a warn spike", () => {
    expect(detectRunCostAnomaly({
      currentTokens: 200,
      recentBaselineTokens: [100, 100, 100],
    })).toEqual({
      severity: "warn",
      ratioToMedian: 2,
      medianBaselineTokens: 100,
      reasons: ["warn_spike_vs_median"],
    });
  });

  it("marks token usage at the critical multiplier as a critical spike", () => {
    expect(detectRunCostAnomaly({
      currentTokens: 350,
      recentBaselineTokens: [100, 100, 100],
    })).toEqual({
      severity: "critical",
      ratioToMedian: 3.5,
      medianBaselineTokens: 100,
      reasons: ["critical_spike_vs_median"],
    });
  });

  it("computes the exact median for an odd number of baseline samples", () => {
    const result = detectRunCostAnomaly({
      currentTokens: 100,
      recentBaselineTokens: [120, 80, 100],
    });

    expect(result.medianBaselineTokens).toBe(100);
    expect(result.ratioToMedian).toBe(1);
    expect(result.severity).toBe("normal");
  });

  it("computes the exact median for an even number of baseline samples", () => {
    const result = detectRunCostAnomaly({
      currentTokens: 110,
      recentBaselineTokens: [140, 80, 120, 100],
    });

    expect(result.medianBaselineTokens).toBe(110);
    expect(result.ratioToMedian).toBe(1);
    expect(result.severity).toBe("normal");
  });

  it("forces critical severity when current tokens reach the hard cap", () => {
    expect(detectRunCostAnomaly({
      currentTokens: 150,
      recentBaselineTokens: [100, 100, 100],
      hardCapTokens: 150,
    })).toEqual({
      severity: "critical",
      ratioToMedian: 1.5,
      medianBaselineTokens: 100,
      reasons: ["hard_cap_exceeded"],
    });
  });

  it("sanitizes negative and NaN current token values to zero", () => {
    for (const currentTokens of [-10, Number.NaN]) {
      expect(detectRunCostAnomaly({
        currentTokens,
        recentBaselineTokens: [100, 100, 100],
      })).toEqual({
        severity: "normal",
        ratioToMedian: 0,
        medianBaselineTokens: 100,
        reasons: [],
      });
    }
  });

  it("filters negative, zero, and NaN baseline samples before computing the median", () => {
    expect(detectRunCostAnomaly({
      currentTokens: 100,
      recentBaselineTokens: [-50, 0, Number.NaN, 80, 100, 120],
    })).toEqual({
      severity: "normal",
      ratioToMedian: 1,
      medianBaselineTokens: 100,
      reasons: [],
    });
  });

  it("rounds ratioToMedian to two decimal places", () => {
    const result = detectRunCostAnomaly({
      currentTokens: 100,
      recentBaselineTokens: [300, 300, 300],
    });

    expect(result.ratioToMedian).toBe(0.33);
  });

  it("honors custom baseline sample and multiplier thresholds", () => {
    expect(detectRunCostAnomaly({
      currentTokens: 150,
      recentBaselineTokens: [90, 110],
      minBaselineSamples: 2,
      warnMultiplier: 1.5,
      criticalMultiplier: 2,
    })).toEqual({
      severity: "warn",
      ratioToMedian: 1.5,
      medianBaselineTokens: 100,
      reasons: ["warn_spike_vs_median"],
    });
  });
});
