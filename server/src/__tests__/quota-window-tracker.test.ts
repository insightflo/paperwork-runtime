import { describe, expect, it } from "vitest";
import { computeSlidingQuotaUsage } from "../services/quota-window-tracker.js";

describe("computeSlidingQuotaUsage", () => {
  it("excludes expired events at or before the lower window boundary", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 1_000,
      events: [
        { timestampMs: 89_999, tokens: 200 },
        { timestampMs: 90_000, tokens: 300 },
        { timestampMs: 90_001, tokens: 400 },
      ],
    });

    expect(result).toEqual({
      usedTokens: 400,
      remainingTokens: 600,
      headroomPct: 60,
      activeEventCount: 1,
      nextExpiryInMs: 1,
    });
  });

  it("excludes future events even when they have positive finite token counts", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 1_000,
      events: [
        { timestampMs: 99_000, tokens: 100 },
        { timestampMs: 100_001, tokens: 500 },
        { timestampMs: 120_000, tokens: 700 },
      ],
    });

    expect(result.usedTokens).toBe(100);
    expect(result.activeEventCount).toBe(1);
  });

  it("uses an open lower boundary and a closed upper boundary", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 1_000,
      events: [
        { timestampMs: 90_000, tokens: 200 },
        { timestampMs: 100_000, tokens: 300 },
      ],
    });

    expect(result.usedTokens).toBe(300);
    expect(result.activeEventCount).toBe(1);
    expect(result.nextExpiryInMs).toBe(10_000);
  });

  it("ignores events whose token counts are not finite positive numbers", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 1_000,
      events: [
        { timestampMs: 95_000, tokens: 0 },
        { timestampMs: 95_001, tokens: -10 },
        { timestampMs: 95_002, tokens: Number.NaN },
        { timestampMs: 95_003, tokens: Number.POSITIVE_INFINITY },
        { timestampMs: 95_004, tokens: 25 },
      ],
    });

    expect(result.usedTokens).toBe(25);
    expect(result.activeEventCount).toBe(1);
  });

  it("rounds headroom percentage to one decimal place", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 300,
      events: [{ timestampMs: 95_000, tokens: 100 }],
    });

    expect(result.usedTokens).toBe(100);
    expect(result.remainingTokens).toBe(200);
    expect(result.headroomPct).toBe(66.7);
  });

  it("clamps headroom to zero when usage exceeds the window limit", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 100,
      events: [
        { timestampMs: 95_000, tokens: 80 },
        { timestampMs: 96_000, tokens: 70 },
      ],
    });

    expect(result.usedTokens).toBe(150);
    expect(result.remainingTokens).toBe(0);
    expect(result.headroomPct).toBe(0);
  });

  it("keeps headroom at one hundred when no active usage exists", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 100,
      events: [],
    });

    expect(result).toEqual({
      usedTokens: 0,
      remainingTokens: 100,
      headroomPct: 100,
      activeEventCount: 0,
      nextExpiryInMs: null,
    });
  });

  it("computes next expiry from the earliest active event regardless of input order", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 1_000,
      events: [
        { timestampMs: 98_000, tokens: 10 },
        { timestampMs: 93_000, tokens: 20 },
        { timestampMs: 96_000, tokens: 30 },
      ],
    });

    expect(result.activeEventCount).toBe(3);
    expect(result.nextExpiryInMs).toBe(3_000);
  });

  it("returns zero remaining and full headroom for a zero window limit", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: 0,
      events: [{ timestampMs: 95_000, tokens: 50 }],
    });

    expect(result.usedTokens).toBe(50);
    expect(result.remainingTokens).toBe(0);
    expect(result.headroomPct).toBe(100);
    expect(result.activeEventCount).toBe(1);
  });

  it("returns full headroom for a negative window limit", () => {
    const result = computeSlidingQuotaUsage({
      nowMs: 100_000,
      windowMs: 10_000,
      windowLimitTokens: -500,
      events: [{ timestampMs: 95_000, tokens: 50 }],
    });

    expect(result.remainingTokens).toBe(0);
    expect(result.headroomPct).toBe(100);
  });
});
