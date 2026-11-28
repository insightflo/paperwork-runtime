import { describe, expect, it } from "vitest";
import {
  rollupRunTokenTelemetry,
  type RunTelemetryRecord,
} from "../services/run-telemetry-rollup.js";

describe("rollupRunTokenTelemetry", () => {
  it("returns a zeroed rollup for empty input", () => {
    expect(rollupRunTokenTelemetry([])).toEqual({
      totalRuns: 0,
      totalTokens: 0,
      overallCacheHitPct: 0,
      freeLocalRunSharePct: 0,
      byAdapter: [],
    });
  });

  it("aggregates multiple runs by trimmed adapter type and sorts by token volume", () => {
    const records: RunTelemetryRecord[] = [
      {
        adapterType: " openai ",
        inputTokens: 400,
        cachedInputTokens: 100,
        outputTokens: 200,
        isFreeLocal: true,
      },
      {
        adapterType: "anthropic",
        inputTokens: 100,
        cachedInputTokens: 25,
        outputTokens: 50,
      },
      {
        adapterType: "anthropic",
        inputTokens: 200,
        cachedInputTokens: 75,
        outputTokens: 100,
        isFreeLocal: true,
      },
      {
        adapterType: "   ",
        inputTokens: 50,
        outputTokens: 50,
      },
    ];

    const result = rollupRunTokenTelemetry(records);

    expect(result.totalRuns).toBe(4);
    expect(result.totalTokens).toBe(1150);
    expect(result.overallCacheHitPct).toBe(26.7);
    expect(result.freeLocalRunSharePct).toBe(50);
    expect(result.byAdapter).toEqual([
      {
        adapterType: "openai",
        runs: 1,
        totalInputTokens: 400,
        totalCachedInputTokens: 100,
        totalOutputTokens: 200,
        cacheHitPct: 25,
      },
      {
        adapterType: "anthropic",
        runs: 2,
        totalInputTokens: 300,
        totalCachedInputTokens: 100,
        totalOutputTokens: 150,
        cacheHitPct: 33.3,
      },
      {
        adapterType: "unknown",
        runs: 1,
        totalInputTokens: 50,
        totalCachedInputTokens: 0,
        totalOutputTokens: 50,
        cacheHitPct: 0,
      },
    ]);
  });

  it("breaks token-volume ties by adapter type in ascending order", () => {
    const result = rollupRunTokenTelemetry([
      { adapterType: "zeta", inputTokens: 60, outputTokens: 40 },
      { adapterType: "alpha", inputTokens: 100, outputTokens: 0 },
      { adapterType: "beta", inputTokens: 25, outputTokens: 75 },
      { adapterType: "large", inputTokens: 101, outputTokens: 0 },
    ]);

    expect(result.byAdapter.map((row) => row.adapterType)).toEqual([
      "large",
      "alpha",
      "beta",
      "zeta",
    ]);
  });

  it("clamps cached input tokens to the sanitized input token count", () => {
    const result = rollupRunTokenTelemetry([
      {
        adapterType: "clamped",
        inputTokens: 100,
        cachedInputTokens: 150,
        outputTokens: 10,
      },
      {
        adapterType: "plain",
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 10,
      },
    ]);

    expect(result.byAdapter).toEqual([
      expect.objectContaining({
        adapterType: "clamped",
        totalCachedInputTokens: 100,
        cacheHitPct: 100,
      }),
      expect.objectContaining({
        adapterType: "plain",
        totalCachedInputTokens: 0,
        cacheHitPct: 0,
      }),
    ]);
    expect(result.overallCacheHitPct).toBe(50);
    expect(result.totalTokens).toBe(220);
  });

  it("computes free-local offload share across all runs", () => {
    const result = rollupRunTokenTelemetry([
      { adapterType: "local-a", inputTokens: 0, outputTokens: 0, isFreeLocal: true },
      { adapterType: "local-b", inputTokens: 0, outputTokens: 0, isFreeLocal: true },
      { adapterType: "cloud-a", inputTokens: 0, outputTokens: 0, isFreeLocal: false },
      { adapterType: "cloud-b", inputTokens: 0, outputTokens: 0 },
    ]);

    expect(result.totalRuns).toBe(4);
    expect(result.freeLocalRunSharePct).toBe(50);
  });

  it("sanitizes negative and NaN token counts to zero", () => {
    const result = rollupRunTokenTelemetry([
      {
        adapterType: "bad",
        inputTokens: -100,
        cachedInputTokens: 50,
        outputTokens: Number.NaN,
        isFreeLocal: true,
      },
      {
        adapterType: "bad",
        inputTokens: Number.NaN,
        cachedInputTokens: Number.NaN,
        outputTokens: -25,
      },
      {
        adapterType: "good",
        inputTokens: 10,
        cachedInputTokens: 5,
        outputTokens: 5,
      },
    ]);

    expect(result.byAdapter).toEqual([
      expect.objectContaining({
        adapterType: "good",
        totalInputTokens: 10,
        totalCachedInputTokens: 5,
        totalOutputTokens: 5,
      }),
      expect.objectContaining({
        adapterType: "bad",
        runs: 2,
        totalInputTokens: 0,
        totalCachedInputTokens: 0,
        totalOutputTokens: 0,
        cacheHitPct: 0,
      }),
    ]);
    expect(result.totalTokens).toBe(15);
    expect(result.overallCacheHitPct).toBe(50);
    expect(result.freeLocalRunSharePct).toBe(33.3);
  });
});
