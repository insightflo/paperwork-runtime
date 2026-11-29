import { describe, expect, it } from "vitest";
import {
  computeAdaptiveOversightInterval,
  DEFAULT_BASE_INTERVAL_MS,
  DEFAULT_MAX_INTERVAL_MS,
} from "../services/oversight-cadence-scaler.js";

describe("oversight cadence scaler", () => {
  it("resets to the base interval for an active incident", () => {
    const decision = computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 8,
      hasActiveIncident: true,
      remainingHeadroomPct: 0,
      baseIntervalMs: 30_000,
      maxIntervalMs: 45_000,
    });

    expect(decision).toEqual({
      nextIntervalMs: 30_000,
      multiplier: 1,
      reason: "active_incident_fast_cadence",
    });
  });

  it("applies exponential backoff to consecutive idle ticks", () => {
    const input = {
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
      maxIntervalMs: 1_000_000,
    };

    expect(computeAdaptiveOversightInterval({ ...input, consecutiveIdleTicks: 0 })).toMatchObject({
      nextIntervalMs: 60_000,
      multiplier: 1,
    });
    expect(computeAdaptiveOversightInterval({ ...input, consecutiveIdleTicks: 1 })).toMatchObject({
      nextIntervalMs: 120_000,
      multiplier: 2,
    });
    expect(computeAdaptiveOversightInterval({ ...input, consecutiveIdleTicks: 2 })).toMatchObject({
      nextIntervalMs: 240_000,
      multiplier: 4,
    });
    expect(computeAdaptiveOversightInterval({ ...input, consecutiveIdleTicks: 3 })).toMatchObject({
      nextIntervalMs: 480_000,
      multiplier: 8,
    });
  });

  it("caps idle-tick exponential growth at the fourth tick", () => {
    const input = {
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
      maxIntervalMs: 2_000_000,
    };

    expect(computeAdaptiveOversightInterval({ ...input, consecutiveIdleTicks: 4 }).multiplier).toBe(16);
    expect(computeAdaptiveOversightInterval({ ...input, consecutiveIdleTicks: 9 }).multiplier).toBe(16);
  });

  it("doubles the idle multiplier when remaining headroom is low", () => {
    const input = {
      consecutiveIdleTicks: 2,
      hasActiveIncident: false,
      maxIntervalMs: 1_000_000,
    };

    expect(computeAdaptiveOversightInterval({ ...input, remainingHeadroomPct: 21 })).toMatchObject({
      nextIntervalMs: 240_000,
      multiplier: 4,
      reason: "idle_exponential_backoff",
    });
    expect(computeAdaptiveOversightInterval({ ...input, remainingHeadroomPct: 20 })).toMatchObject({
      nextIntervalMs: 480_000,
      multiplier: 8,
      reason: "idle_exponential_backoff_low_headroom_conservation",
    });
  });

  it("clamps the next interval to the maximum while preserving the computed multiplier", () => {
    const decision = computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 4,
      hasActiveIncident: false,
      remainingHeadroomPct: 10,
    });

    expect(decision).toEqual({
      nextIntervalMs: DEFAULT_MAX_INTERVAL_MS,
      multiplier: 32,
      reason: "idle_exponential_backoff_low_headroom_conservation",
    });
    expect(DEFAULT_BASE_INTERVAL_MS).toBe(60_000);
    expect(DEFAULT_MAX_INTERVAL_MS).toBe(600_000);
  });

  it("sanitizes negative, fractional, and NaN inputs deterministically", () => {
    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: -4,
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
    })).toMatchObject({ nextIntervalMs: 60_000, multiplier: 1 });

    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: Number.NaN,
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
    })).toMatchObject({ nextIntervalMs: 60_000, multiplier: 1 });

    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 0,
      hasActiveIncident: false,
      remainingHeadroomPct: -1,
      maxIntervalMs: 1_000_000,
    })).toMatchObject({ nextIntervalMs: 120_000, multiplier: 2 });

    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 2.9,
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
      maxIntervalMs: 1_000_000,
    })).toMatchObject({ nextIntervalMs: 240_000, multiplier: 4 });

    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 0,
      hasActiveIncident: false,
      remainingHeadroomPct: Number.NaN,
      maxIntervalMs: 1_000_000,
    })).toMatchObject({ nextIntervalMs: 120_000, multiplier: 2 });
  });

  it("sanitizes interval bounds and keeps maxIntervalMs at or above baseIntervalMs", () => {
    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 0,
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
      baseIntervalMs: 250,
      maxIntervalMs: 100,
    })).toMatchObject({ nextIntervalMs: 1_000, multiplier: 1 });

    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 0,
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
      baseIntervalMs: 5_000,
      maxIntervalMs: 1_000,
    })).toMatchObject({ nextIntervalMs: 5_000, multiplier: 1 });

    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 0,
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
      baseIntervalMs: -5_000,
      maxIntervalMs: -1_000,
    })).toMatchObject({ nextIntervalMs: 1_000, multiplier: 1 });

    expect(computeAdaptiveOversightInterval({
      consecutiveIdleTicks: 0,
      hasActiveIncident: false,
      remainingHeadroomPct: 100,
      baseIntervalMs: Number.NaN,
      maxIntervalMs: Number.NaN,
    })).toMatchObject({ nextIntervalMs: DEFAULT_BASE_INTERVAL_MS, multiplier: 1 });
  });
});
