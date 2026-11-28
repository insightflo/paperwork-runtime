export interface TokenBurnSample {
  timestampMs: number;
  tokens: number;
}

export interface VelocityLimitConfig {
  windowMs: number;
  maxTokensPerWindow: number;
  burstAllowanceRatio?: number;
}

export interface VelocityCheckResult {
  allowed: boolean;
  windowTokens: number;
  effectiveLimit: number;
  utilizationPct: number;
  retryAfterMs: number;
}

function sanitizeSampleTokens(tokens: number): number {
  return Number.isNaN(tokens) || tokens < 0 ? 0 : tokens;
}

export function evaluateTokenVelocity(
  samples: readonly TokenBurnSample[],
  requestedTokens: number,
  nowMs: number,
  config: VelocityLimitConfig,
): VelocityCheckResult {
  const windowStartMs = nowMs - config.windowMs;
  const inWindow = samples
    .filter((sample) => sample.timestampMs > windowStartMs && sample.timestampMs <= nowMs)
    .map((sample) => ({
      timestampMs: sample.timestampMs,
      tokens: sanitizeSampleTokens(sample.tokens),
    }));
  const windowTokens = inWindow.reduce((total, sample) => total + sample.tokens, 0);
  const configuredBurstRatio = config.burstAllowanceRatio ?? 1;
  const burstRatio = Math.max(1, Number.isFinite(configuredBurstRatio) ? configuredBurstRatio : 1);
  const effectiveLimit = Math.max(0, Math.floor(config.maxTokensPerWindow * burstRatio));
  const req = Math.max(0, Math.floor(Number.isFinite(requestedTokens) ? requestedTokens : 0));
  const allowed =
    (effectiveLimit > 0 && windowTokens + req <= effectiveLimit) ||
    (req === 0 && windowTokens <= effectiveLimit);
  const utilizationPct = effectiveLimit > 0
    ? Math.min(100, Math.round((windowTokens / effectiveLimit) * 1000) / 10)
    : 100;

  if (allowed) {
    return {
      allowed,
      windowTokens,
      effectiveLimit,
      utilizationPct,
      retryAfterMs: 0,
    };
  }

  let retryAfterMs = Math.max(1, Math.floor(config.windowMs));
  let freed = 0;
  const oldestFirst = [...inWindow].sort((left, right) => left.timestampMs - right.timestampMs);
  for (const sample of oldestFirst) {
    freed += sample.tokens;
    if (windowTokens - freed + req <= effectiveLimit) {
      retryAfterMs = Math.max(1, (sample.timestampMs + config.windowMs) - nowMs);
      break;
    }
  }

  return {
    allowed,
    windowTokens,
    effectiveLimit,
    utilizationPct,
    retryAfterMs,
  };
}
