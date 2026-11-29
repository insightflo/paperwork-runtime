export const DEFAULT_BASE_BACKOFF_MS = 5_000;
export const DEFAULT_MAX_BACKOFF_MS = 120_000;
export const DEFAULT_MAX_ATTEMPTS = 4;

export interface RetryBackoffBudgetInput {
  attempt: number;
  cumulativeTokensUsed: number;
  tokenBudgetCap: number;
  transient: boolean;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxAttempts?: number;
}

export interface RetryBackoffBudgetDecision {
  shouldRetry: boolean;
  delayMs: number;
  reason: string;
}

function sanitizeNonNegativeFinite(value: number | undefined, defaultValue: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return defaultValue;
  return value;
}

export function evaluateTokenAwareRetry(input: RetryBackoffBudgetInput): RetryBackoffBudgetDecision {
  const baseBackoffMs = sanitizeNonNegativeFinite(input.baseBackoffMs, DEFAULT_BASE_BACKOFF_MS);
  const configuredMaxBackoffMs = sanitizeNonNegativeFinite(input.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS);
  const maxBackoffMs = Math.max(configuredMaxBackoffMs, baseBackoffMs);
  const maxAttempts = sanitizeNonNegativeFinite(input.maxAttempts, DEFAULT_MAX_ATTEMPTS);

  if (!input.transient) {
    return { shouldRetry: false, delayMs: 0, reason: "non_transient_failure" };
  }

  if (input.attempt >= maxAttempts) {
    return { shouldRetry: false, delayMs: 0, reason: "max_attempts_reached" };
  }

  if (input.tokenBudgetCap > 0 && input.cumulativeTokensUsed >= input.tokenBudgetCap) {
    return { shouldRetry: false, delayMs: 0, reason: "token_budget_exhausted" };
  }

  let delayMs = baseBackoffMs * Math.pow(2, Math.max(0, input.attempt - 1));
  if (input.tokenBudgetCap > 0 && input.cumulativeTokensUsed / input.tokenBudgetCap >= 0.75) {
    delayMs *= 2;
  }
  delayMs = Math.min(delayMs, maxBackoffMs);

  return { shouldRetry: true, delayMs, reason: "retry_allowed" };
}
