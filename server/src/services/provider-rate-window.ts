export interface ProviderRequestEvent {
  timestampMs: number;
  tokens: number;
}

export interface ProviderRateLimits {
  windowMs: number;
  maxRequests: number;
  maxTokens: number;
}

export interface ProviderRateStatus {
  allowed: boolean;
  usedRequests: number;
  usedTokens: number;
  remainingRequests: number;
  remainingTokens: number;
  limitedBy: "none" | "requests" | "tokens" | "both";
  resetAfterMs: number;
}

function sanitizeTokenCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function checkProviderRateWindow(
  events: readonly ProviderRequestEvent[],
  nextTokens: number,
  nowMs: number,
  limits: ProviderRateLimits,
): ProviderRateStatus {
  const windowStartMs = nowMs - limits.windowMs;
  const inWindow: ProviderRequestEvent[] = [];

  for (const event of events) {
    if (event.timestampMs > windowStartMs && event.timestampMs <= nowMs) {
      inWindow.push({
        timestampMs: event.timestampMs,
        tokens: sanitizeTokenCount(event.tokens),
      });
    }
  }

  const reqTokens = sanitizeTokenCount(nextTokens);
  const usedRequests = inWindow.length;
  const usedTokens = inWindow.reduce((total, event) => total + event.tokens, 0);
  const reqExceeded = limits.maxRequests <= 0 || usedRequests + 1 > limits.maxRequests;
  const tokExceeded = limits.maxTokens <= 0 || usedTokens + reqTokens > limits.maxTokens;
  const limitedBy = reqExceeded && tokExceeded
    ? "both"
    : reqExceeded
      ? "requests"
      : tokExceeded
        ? "tokens"
        : "none";
  const allowed = limitedBy === "none";
  const remainingRequests = Math.max(0, limits.maxRequests - usedRequests);
  const remainingTokens = Math.max(0, limits.maxTokens - usedTokens);

  let resetAfterMs = 0;
  if (!allowed && inWindow.length > 0) {
    let minTimestampInWindow = inWindow[0].timestampMs;
    for (let index = 1; index < inWindow.length; index += 1) {
      minTimestampInWindow = Math.min(minTimestampInWindow, inWindow[index].timestampMs);
    }
    resetAfterMs = Math.max(1, (minTimestampInWindow + limits.windowMs) - nowMs);
  }

  return {
    allowed,
    usedRequests,
    usedTokens,
    remainingRequests,
    remainingTokens,
    limitedBy,
    resetAfterMs,
  };
}
