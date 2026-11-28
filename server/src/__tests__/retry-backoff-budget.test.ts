import { describe, expect, it } from "vitest";
import {
  planNextRetryBackoff,
  type RetryBackoffConfig,
} from "../services/retry-backoff-budget.js";

const baseConfig: RetryBackoffConfig = {
  baseDelayMs: 100,
  maxDelayMs: 10_000,
  maxAttempts: 5,
  maxTotalDelayMs: 10_000,
};

describe("planNextRetryBackoff", () => {
  it("schedules exponential progression from completed attempts", () => {
    expect(planNextRetryBackoff(1, 0, baseConfig)).toEqual({
      allowRetry: true,
      nextAttempt: 2,
      delayMs: 100,
      cumulativeDelayMs: 100,
      reason: "scheduled",
    });

    expect(planNextRetryBackoff(2, 100, baseConfig)).toEqual({
      allowRetry: true,
      nextAttempt: 3,
      delayMs: 200,
      cumulativeDelayMs: 300,
      reason: "scheduled",
    });

    expect(planNextRetryBackoff(3, 300, baseConfig)).toEqual({
      allowRetry: true,
      nextAttempt: 4,
      delayMs: 400,
      cumulativeDelayMs: 700,
      reason: "scheduled",
    });
  });

  it("uses the base delay when no attempts have completed", () => {
    expect(planNextRetryBackoff(0, 0, baseConfig)).toEqual({
      allowRetry: true,
      nextAttempt: 1,
      delayMs: 100,
      cumulativeDelayMs: 100,
      reason: "scheduled",
    });
  });

  it("caps the scheduled delay at maxDelayMs", () => {
    const decision = planNextRetryBackoff(3, 0, {
      ...baseConfig,
      baseDelayMs: 1_000,
      maxDelayMs: 1_500,
    });

    expect(decision).toEqual({
      allowRetry: true,
      nextAttempt: 4,
      delayMs: 1_500,
      cumulativeDelayMs: 1_500,
      reason: "scheduled",
    });
  });

  it("stops retrying when maxAttempts is reached", () => {
    const decision = planNextRetryBackoff(5, 700, baseConfig);

    expect(decision).toEqual({
      allowRetry: false,
      nextAttempt: 5,
      delayMs: 0,
      cumulativeDelayMs: 700,
      reason: "max_attempts_reached",
    });
  });

  it("stops retrying when the next delay would exhaust maxTotalDelayMs", () => {
    const decision = planNextRetryBackoff(2, 950, {
      ...baseConfig,
      maxTotalDelayMs: 1_000,
    });

    expect(decision).toEqual({
      allowRetry: false,
      nextAttempt: 2,
      delayMs: 0,
      cumulativeDelayMs: 950,
      reason: "delay_budget_exhausted",
    });
  });

  it("allows a delay that exactly matches the remaining total delay budget", () => {
    const decision = planNextRetryBackoff(2, 800, {
      ...baseConfig,
      maxTotalDelayMs: 1_000,
    });

    expect(decision).toEqual({
      allowRetry: true,
      nextAttempt: 3,
      delayMs: 200,
      cumulativeDelayMs: 1_000,
      reason: "scheduled",
    });
  });

  it("uses a custom multiplier for exponential progression", () => {
    const decision = planNextRetryBackoff(3, 0, {
      ...baseConfig,
      multiplier: 3,
    });

    expect(decision).toEqual({
      allowRetry: true,
      nextAttempt: 4,
      delayMs: 900,
      cumulativeDelayMs: 900,
      reason: "scheduled",
    });
  });

  it("rejects invalid config values", () => {
    const invalidConfigs: RetryBackoffConfig[] = [
      { ...baseConfig, baseDelayMs: -1 },
      { ...baseConfig, maxDelayMs: -1 },
      { ...baseConfig, maxAttempts: 0 },
      { ...baseConfig, maxTotalDelayMs: -1 },
      { ...baseConfig, multiplier: 0 },
      { ...baseConfig, multiplier: Number.NaN },
      { ...baseConfig, baseDelayMs: Number.POSITIVE_INFINITY },
    ];

    for (const config of invalidConfigs) {
      const decision = planNextRetryBackoff(1, 50, config);
      expect(decision.allowRetry).toBe(false);
      expect(decision.reason).toBe("invalid_config");
      expect(decision.nextAttempt).toBe(1);
      expect(decision.delayMs).toBe(0);
      expect(decision.cumulativeDelayMs).toBe(50);
    }
  });

  it("sanitizes fractional and negative attempt inputs", () => {
    const decision = planNextRetryBackoff(2.9, -10, baseConfig);

    expect(decision).toEqual({
      allowRetry: true,
      nextAttempt: 3,
      delayMs: 200,
      cumulativeDelayMs: 200,
      reason: "scheduled",
    });
  });
});
