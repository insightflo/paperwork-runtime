import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_WAKEUPS_PER_WINDOW,
  DEFAULT_RATE_WINDOW_MS,
  evaluateWakeupRateLimit,
} from "../services/wakeup-rate-limiter.js";

describe("evaluateWakeupRateLimit", () => {
  it("allows wakeups under the configured limit", () => {
    expect(evaluateWakeupRateLimit({
      recentWakeupTimestampsMs: [99_000],
      nowMs: 100_000,
      maxWakeups: 3,
      windowMs: 10_000,
    })).toEqual({
      allowed: true,
      recentCount: 1,
      retryAfterMs: 0,
      reason: "within_rate_limit",
    });
  });

  it("denies wakeups over the configured limit with exact retryAfterMs", () => {
    expect(evaluateWakeupRateLimit({
      recentWakeupTimestampsMs: [97_000, 95_000, 96_000],
      nowMs: 100_000,
      maxWakeups: 3,
      windowMs: 10_000,
    })).toEqual({
      allowed: false,
      recentCount: 3,
      retryAfterMs: 5_000,
      reason: "rate_limit_exceeded",
    });
  });

  it("excludes expired timestamps outside the rate window", () => {
    expect(evaluateWakeupRateLimit({
      recentWakeupTimestampsMs: [90_000, 90_001],
      nowMs: 100_000,
      maxWakeups: 2,
      windowMs: 10_000,
    })).toEqual({
      allowed: true,
      recentCount: 1,
      retryAfterMs: 0,
      reason: "within_rate_limit",
    });
  });

  it("allows urgent wakeups even when the rate limit is exceeded", () => {
    expect(evaluateWakeupRateLimit({
      recentWakeupTimestampsMs: [95_000, 96_000, 97_000],
      nowMs: 100_000,
      urgent: true,
      maxWakeups: 3,
      windowMs: 10_000,
    })).toEqual({
      allowed: true,
      recentCount: 3,
      retryAfterMs: 0,
      reason: "urgent_bypass",
    });
  });

  it("allows wakeups with empty history", () => {
    expect(evaluateWakeupRateLimit({
      recentWakeupTimestampsMs: [],
      nowMs: 100_000,
    })).toEqual({
      allowed: true,
      recentCount: 0,
      retryAfterMs: 0,
      reason: "within_rate_limit",
    });
  });

  it("uses the default limit and window when overrides are omitted", () => {
    const nowMs = 1_000_000;
    const recentWakeupTimestampsMs = Array.from(
      { length: DEFAULT_MAX_WAKEUPS_PER_WINDOW },
      (_, index) => nowMs - DEFAULT_RATE_WINDOW_MS + 1 + index,
    );

    expect(evaluateWakeupRateLimit({
      recentWakeupTimestampsMs,
      nowMs,
    })).toEqual({
      allowed: false,
      recentCount: DEFAULT_MAX_WAKEUPS_PER_WINDOW,
      retryAfterMs: 1,
      reason: "rate_limit_exceeded",
    });
  });
});
