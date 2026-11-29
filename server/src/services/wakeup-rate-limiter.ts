export const DEFAULT_MAX_WAKEUPS_PER_WINDOW = 6;
export const DEFAULT_RATE_WINDOW_MS = 10 * 60 * 1000;

export interface WakeupRateLimitInput {
  recentWakeupTimestampsMs: ReadonlyArray<number>;
  nowMs: number;
  urgent?: boolean;
  maxWakeups?: number;
  windowMs?: number;
}

export interface WakeupRateLimitDecision {
  allowed: boolean;
  recentCount: number;
  retryAfterMs: number;
  reason: string;
}

export function evaluateWakeupRateLimit(input: WakeupRateLimitInput): WakeupRateLimitDecision {
  const maxWakeups = input.maxWakeups ?? DEFAULT_MAX_WAKEUPS_PER_WINDOW;
  const windowMs = input.windowMs ?? DEFAULT_RATE_WINDOW_MS;
  const windowStartMs = input.nowMs - windowMs;
  const recentWakeupTimestampsMs = input.recentWakeupTimestampsMs.filter(
    (timestampMs) => timestampMs > windowStartMs && timestampMs <= input.nowMs,
  );
  const recentCount = recentWakeupTimestampsMs.length;

  if (input.urgent === true) {
    return {
      allowed: true,
      recentCount,
      retryAfterMs: 0,
      reason: "urgent_bypass",
    };
  }

  if (recentCount < maxWakeups) {
    return {
      allowed: true,
      recentCount,
      retryAfterMs: 0,
      reason: "within_rate_limit",
    };
  }

  const earliestInWindow = Math.min(...recentWakeupTimestampsMs);
  return {
    allowed: false,
    recentCount,
    retryAfterMs: Math.max(1, earliestInWindow + windowMs - input.nowMs),
    reason: "rate_limit_exceeded",
  };
}
