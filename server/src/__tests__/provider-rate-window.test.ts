import { describe, expect, it } from "vitest";
import {
  checkProviderRateWindow,
  type ProviderRequestEvent,
} from "../services/provider-rate-window.js";

function event(timestampMs: number, tokens: number): ProviderRequestEvent {
  return { timestampMs, tokens };
}

describe("checkProviderRateWindow", () => {
  it("allows the next request when the window is empty", () => {
    const result = checkProviderRateWindow([], 5, 10_000, {
      windowMs: 1_000,
      maxRequests: 2,
      maxTokens: 10,
    });

    expect(result).toEqual({
      allowed: true,
      usedRequests: 0,
      usedTokens: 0,
      remainingRequests: 2,
      remainingTokens: 10,
      limitedBy: "none",
      resetAfterMs: 0,
    });
  });

  it("excludes events at the exact lower boundary and includes events up to now", () => {
    const result = checkProviderRateWindow([
      event(9_000, 100),
      event(9_001, 2),
      event(10_000, 3),
      event(10_001, 100),
    ], 1, 10_000, {
      windowMs: 1_000,
      maxRequests: 5,
      maxTokens: 10,
    });

    expect(result).toMatchObject({
      allowed: true,
      usedRequests: 2,
      usedTokens: 5,
      remainingRequests: 3,
      remainingTokens: 5,
      limitedBy: "none",
      resetAfterMs: 0,
    });
  });

  it("blocks the next request when the request-count limit is hit", () => {
    const result = checkProviderRateWindow([
      event(9_500, 1),
      event(9_700, 1),
    ], 1, 10_000, {
      windowMs: 1_000,
      maxRequests: 2,
      maxTokens: 100,
    });

    expect(result).toMatchObject({
      allowed: false,
      usedRequests: 2,
      usedTokens: 2,
      remainingRequests: 0,
      remainingTokens: 98,
      limitedBy: "requests",
    });
    expect(result.resetAfterMs).toBe(500);
  });

  it("blocks the next request when the token-volume limit is hit", () => {
    const result = checkProviderRateWindow([
      event(9_500, 4),
      event(9_700, 4),
    ], 3, 10_000, {
      windowMs: 1_000,
      maxRequests: 10,
      maxTokens: 10,
    });

    expect(result).toMatchObject({
      allowed: false,
      usedRequests: 2,
      usedTokens: 8,
      remainingRequests: 8,
      remainingTokens: 2,
      limitedBy: "tokens",
    });
    expect(result.resetAfterMs).toBe(500);
  });

  it("reports both limits when request count and token volume are exceeded together", () => {
    const result = checkProviderRateWindow([
      event(9_500, 6),
      event(9_700, 6),
    ], 1, 10_000, {
      windowMs: 1_000,
      maxRequests: 2,
      maxTokens: 12,
    });

    expect(result).toMatchObject({
      allowed: false,
      usedRequests: 2,
      usedTokens: 12,
      remainingRequests: 0,
      remainingTokens: 0,
      limitedBy: "both",
    });
    expect(result.resetAfterMs).toBe(500);
  });

  it("calculates resetAfterMs from the oldest event in the window", () => {
    const result = checkProviderRateWindow([
      event(9_700, 1),
      event(9_400, 1),
      event(9_900, 1),
    ], 1, 10_000, {
      windowMs: 1_000,
      maxRequests: 3,
      maxTokens: 100,
    });

    expect(result.allowed).toBe(false);
    expect(result.limitedBy).toBe("requests");
    expect(result.resetAfterMs).toBe(400);
  });

  it("sanitizes negative, NaN, infinite, and fractional token counts", () => {
    const events = [
      event(9_100, -10),
      event(9_200, Number.NaN),
      event(9_300, Number.POSITIVE_INFINITY),
      event(9_400, 4.9),
    ];

    for (const nextTokens of [-5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      const result = checkProviderRateWindow(events, nextTokens, 10_000, {
        windowMs: 1_000,
        maxRequests: 10,
        maxTokens: 10,
      });

      expect(result).toMatchObject({
        allowed: true,
        usedRequests: 4,
        usedTokens: 4,
        remainingRequests: 6,
        remainingTokens: 6,
        limitedBy: "none",
        resetAfterMs: 0,
      });
    }
  });
});
