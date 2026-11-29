import { describe, expect, it } from "vitest";
import { evaluateTokenVelocity } from "../services/token-velocity-limiter.js";

describe("evaluateTokenVelocity", () => {
  it("allows a request when samples are empty", () => {
    const result = evaluateTokenVelocity([], 25, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
    });

    expect(result).toEqual({
      allowed: true,
      windowTokens: 0,
      effectiveLimit: 100,
      utilizationPct: 0,
      retryAfterMs: 0,
    });
  });

  it("allows a request within the configured window limit", () => {
    const result = evaluateTokenVelocity([
      { timestampMs: 9_200, tokens: 20 },
      { timestampMs: 9_800, tokens: 30 },
    ], 50, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
    });

    expect(result).toEqual({
      allowed: true,
      windowTokens: 50,
      effectiveLimit: 100,
      utilizationPct: 50,
      retryAfterMs: 0,
    });
  });

  it("applies the burst allowance ratio to the effective limit", () => {
    const result = evaluateTokenVelocity([
      { timestampMs: 9_500, tokens: 120 },
    ], 30, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
      burstAllowanceRatio: 1.5,
    });

    expect(result).toEqual({
      allowed: true,
      windowTokens: 120,
      effectiveLimit: 150,
      utilizationPct: 80,
      retryAfterMs: 0,
    });
  });

  it("excludes samples exactly at the window start and includes samples at now", () => {
    const result = evaluateTokenVelocity([
      { timestampMs: 9_000, tokens: 100 },
      { timestampMs: 9_001, tokens: 10 },
      { timestampMs: 10_000, tokens: 5 },
    ], 85, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
    });

    expect(result).toEqual({
      allowed: true,
      windowTokens: 15,
      effectiveLimit: 100,
      utilizationPct: 15,
      retryAfterMs: 0,
    });
  });

  it("calculates retryAfterMs from the oldest sample that frees enough capacity", () => {
    const result = evaluateTokenVelocity([
      { timestampMs: 9_500, tokens: 40 },
      { timestampMs: 9_200, tokens: 50 },
    ], 30, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
    });

    expect(result).toEqual({
      allowed: false,
      windowTokens: 90,
      effectiveLimit: 100,
      utilizationPct: 90,
      retryAfterMs: 200,
    });
  });

  it("returns the full window as retryAfterMs when the request alone exceeds the limit", () => {
    const result = evaluateTokenVelocity([
      { timestampMs: 9_200, tokens: 10 },
    ], 101, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
    });

    expect(result).toEqual({
      allowed: false,
      windowTokens: 10,
      effectiveLimit: 100,
      utilizationPct: 10,
      retryAfterMs: 1_000,
    });
  });

  it("sanitizes negative and NaN sample tokens to zero", () => {
    const result = evaluateTokenVelocity([
      { timestampMs: 9_100, tokens: -50 },
      { timestampMs: 9_200, tokens: Number.NaN },
      { timestampMs: 9_300, tokens: 20 },
    ], 80, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
    });

    expect(result).toEqual({
      allowed: true,
      windowTokens: 20,
      effectiveLimit: 100,
      utilizationPct: 20,
      retryAfterMs: 0,
    });
  });

  it("normalizes negative and non-finite requested tokens to zero", () => {
    const negativeResult = evaluateTokenVelocity([], -10, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
    });
    const nanResult = evaluateTokenVelocity([], Number.NaN, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 100,
    });

    expect(negativeResult.allowed).toBe(true);
    expect(negativeResult.retryAfterMs).toBe(0);
    expect(nanResult.allowed).toBe(true);
    expect(nanResult.retryAfterMs).toBe(0);
  });

  it("allows a zero-token request even when the effective limit is zero", () => {
    const result = evaluateTokenVelocity([], 0, 10_000, {
      windowMs: 1_000,
      maxTokensPerWindow: 0,
    });

    expect(result).toEqual({
      allowed: true,
      windowTokens: 0,
      effectiveLimit: 0,
      utilizationPct: 100,
      retryAfterMs: 0,
    });
  });
});
