import { describe, expect, it } from "vitest";
import {
  DEFAULT_BASE_BACKOFF_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_BACKOFF_MS,
  evaluateTokenAwareRetry,
} from "../services/retry-backoff-budget.js";

describe("evaluateTokenAwareRetry", () => {
  it("rejects non-transient failures without a retry delay", () => {
    expect(evaluateTokenAwareRetry({
      attempt: 1,
      cumulativeTokensUsed: 0,
      tokenBudgetCap: 1_000,
      transient: false,
    })).toEqual({
      shouldRetry: false,
      delayMs: 0,
      reason: "non_transient_failure",
    });
  });

  it("rejects attempts at the default max-attempts cap", () => {
    expect(evaluateTokenAwareRetry({
      attempt: DEFAULT_MAX_ATTEMPTS,
      cumulativeTokensUsed: 0,
      tokenBudgetCap: 0,
      transient: true,
    })).toEqual({
      shouldRetry: false,
      delayMs: 0,
      reason: "max_attempts_reached",
    });
  });

  it("rejects attempts at a custom max-attempts cap", () => {
    const decision = evaluateTokenAwareRetry({
      attempt: 2,
      cumulativeTokensUsed: 0,
      tokenBudgetCap: 0,
      transient: true,
      maxAttempts: 2,
    });

    expect(decision).toMatchObject({
      shouldRetry: false,
      delayMs: 0,
      reason: "max_attempts_reached",
    });
  });

  it("rejects retry when the cumulative token budget is exhausted", () => {
    expect(evaluateTokenAwareRetry({
      attempt: 1,
      cumulativeTokensUsed: 1_000,
      tokenBudgetCap: 1_000,
      transient: true,
    })).toEqual({
      shouldRetry: false,
      delayMs: 0,
      reason: "token_budget_exhausted",
    });
  });

  it("uses exponential backoff progression with default settings", () => {
    const delays = [1, 2, 3].map((attempt) => evaluateTokenAwareRetry({
      attempt,
      cumulativeTokensUsed: 0,
      tokenBudgetCap: 0,
      transient: true,
    }));

    expect(delays.map((decision) => decision.delayMs)).toEqual([
      DEFAULT_BASE_BACKOFF_MS,
      DEFAULT_BASE_BACKOFF_MS * 2,
      DEFAULT_BASE_BACKOFF_MS * 4,
    ]);
    expect(delays.every((decision) => decision.shouldRetry)).toBe(true);
    expect(delays.every((decision) => decision.reason === "retry_allowed")).toBe(true);
  });

  it("does not apply high-burn scaling below the 75 percent threshold", () => {
    const decision = evaluateTokenAwareRetry({
      attempt: 1,
      cumulativeTokensUsed: 749,
      tokenBudgetCap: 1_000,
      transient: true,
    });

    expect(decision).toMatchObject({
      shouldRetry: true,
      delayMs: DEFAULT_BASE_BACKOFF_MS,
      reason: "retry_allowed",
    });
  });

  it("doubles backoff at the 75 percent high-burn threshold", () => {
    const decision = evaluateTokenAwareRetry({
      attempt: 1,
      cumulativeTokensUsed: 750,
      tokenBudgetCap: 1_000,
      transient: true,
    });

    expect(decision).toMatchObject({
      shouldRetry: true,
      delayMs: DEFAULT_BASE_BACKOFF_MS * 2,
      reason: "retry_allowed",
    });
  });

  it("combines high-burn scaling with exponential progression", () => {
    const decision = evaluateTokenAwareRetry({
      attempt: 2,
      cumulativeTokensUsed: 800,
      tokenBudgetCap: 1_000,
      transient: true,
    });

    expect(decision).toMatchObject({
      shouldRetry: true,
      delayMs: DEFAULT_BASE_BACKOFF_MS * 2 * 2,
      reason: "retry_allowed",
    });
  });

  it("clamps delay to the default maximum backoff", () => {
    const decision = evaluateTokenAwareRetry({
      attempt: 6,
      cumulativeTokensUsed: 0,
      tokenBudgetCap: 0,
      transient: true,
      maxAttempts: 7,
    });

    expect(decision).toMatchObject({
      shouldRetry: true,
      delayMs: DEFAULT_MAX_BACKOFF_MS,
      reason: "retry_allowed",
    });
  });

  it("clamps delay to a custom maximum backoff", () => {
    const decision = evaluateTokenAwareRetry({
      attempt: 3,
      cumulativeTokensUsed: 0,
      tokenBudgetCap: 0,
      transient: true,
      baseBackoffMs: 10_000,
      maxBackoffMs: 30_000,
      maxAttempts: 4,
    });

    expect(decision).toMatchObject({
      shouldRetry: true,
      delayMs: 30_000,
      reason: "retry_allowed",
    });
  });

  it("uses the default base backoff for negative or non-finite values", () => {
    for (const baseBackoffMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const decision = evaluateTokenAwareRetry({
        attempt: 1,
        cumulativeTokensUsed: 0,
        tokenBudgetCap: 0,
        transient: true,
        baseBackoffMs,
      });

      expect(decision).toMatchObject({
        shouldRetry: true,
        delayMs: DEFAULT_BASE_BACKOFF_MS,
        reason: "retry_allowed",
      });
    }
  });

  it("uses the default maximum backoff for negative or non-finite values", () => {
    for (const maxBackoffMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const decision = evaluateTokenAwareRetry({
        attempt: 6,
        cumulativeTokensUsed: 0,
        tokenBudgetCap: 0,
        transient: true,
        maxBackoffMs,
        maxAttempts: 7,
      });

      expect(decision).toMatchObject({
        shouldRetry: true,
        delayMs: DEFAULT_MAX_BACKOFF_MS,
        reason: "retry_allowed",
      });
    }
  });

  it("clamps maximum backoff to at least the base backoff", () => {
    const decision = evaluateTokenAwareRetry({
      attempt: 1,
      cumulativeTokensUsed: 0,
      tokenBudgetCap: 0,
      transient: true,
      baseBackoffMs: 10_000,
      maxBackoffMs: 5_000,
    });

    expect(decision).toMatchObject({
      shouldRetry: true,
      delayMs: 10_000,
      reason: "retry_allowed",
    });
  });

  it("uses the default max attempts for negative or non-finite values", () => {
    for (const maxAttempts of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const firstAttempt = evaluateTokenAwareRetry({
        attempt: 1,
        cumulativeTokensUsed: 0,
        tokenBudgetCap: 0,
        transient: true,
        maxAttempts,
      });
      const cappedAttempt = evaluateTokenAwareRetry({
        attempt: DEFAULT_MAX_ATTEMPTS,
        cumulativeTokensUsed: 0,
        tokenBudgetCap: 0,
        transient: true,
        maxAttempts,
      });

      expect(firstAttempt).toMatchObject({
        shouldRetry: true,
        reason: "retry_allowed",
      });
      expect(cappedAttempt).toMatchObject({
        shouldRetry: false,
        delayMs: 0,
        reason: "max_attempts_reached",
      });
    }
  });
});
