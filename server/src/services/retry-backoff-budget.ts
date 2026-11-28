export interface RetryBackoffConfig {
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
  maxTotalDelayMs: number;
  multiplier?: number;
}

export interface RetryBackoffDecision {
  allowRetry: boolean;
  nextAttempt: number;
  delayMs: number;
  cumulativeDelayMs: number;
  reason: "scheduled" | "max_attempts_reached" | "delay_budget_exhausted" | "invalid_config";
}

export function planNextRetryBackoff(
  completedAttempts: number,
  elapsedDelayMs: number,
  config: RetryBackoffConfig,
): RetryBackoffDecision {
  const completed = Math.max(0, Math.floor(completedAttempts));
  const elapsed = Math.max(0, elapsedDelayMs);
  const multiplier = config.multiplier === undefined ? 2 : config.multiplier;

  const configIsValid =
    Number.isFinite(config.baseDelayMs) &&
    config.baseDelayMs >= 0 &&
    Number.isFinite(config.maxDelayMs) &&
    config.maxDelayMs >= 0 &&
    Number.isFinite(config.maxAttempts) &&
    config.maxAttempts >= 1 &&
    Number.isFinite(config.maxTotalDelayMs) &&
    config.maxTotalDelayMs >= 0 &&
    Number.isFinite(multiplier) &&
    multiplier > 0;

  if (!configIsValid) {
    return {
      allowRetry: false,
      nextAttempt: completed,
      delayMs: 0,
      cumulativeDelayMs: elapsed,
      reason: "invalid_config",
    };
  }

  if (completed >= config.maxAttempts) {
    return {
      allowRetry: false,
      nextAttempt: completed,
      delayMs: 0,
      cumulativeDelayMs: elapsed,
      reason: "max_attempts_reached",
    };
  }

  const rawDelay = Math.round(
    config.baseDelayMs * Math.pow(multiplier, Math.max(0, completed - 1)),
  );
  const delayMs = Math.min(config.maxDelayMs, rawDelay);

  if (elapsed + delayMs > config.maxTotalDelayMs) {
    return {
      allowRetry: false,
      nextAttempt: completed,
      delayMs: 0,
      cumulativeDelayMs: elapsed,
      reason: "delay_budget_exhausted",
    };
  }

  return {
    allowRetry: true,
    nextAttempt: completed + 1,
    delayMs,
    cumulativeDelayMs: elapsed + delayMs,
    reason: "scheduled",
  };
}
