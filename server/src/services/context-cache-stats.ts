export interface CacheTurnSample {
  cacheKey: string;
  inputTokens: number;
  cachedInputTokens: number;
}

export interface CacheEfficiencySummary {
  totalTurns: number;
  uniqueKeys: number;
  repeatKeyRatePct: number;
  tokenCacheHitPct: number;
  estimatedAvoidedTokens: number;
  health: "good" | "degraded" | "cold";
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function sanitizeTokenCount(value: number): number {
  return !Number.isFinite(value) || value < 0 ? 0 : value;
}

export function analyzePromptCacheEfficiency(
  samples: ReadonlyArray<CacheTurnSample>,
): CacheEfficiencySummary {
  const totalTurns = samples.length;
  const keys = new Set<string>();
  let totalInput = 0;
  let totalCached = 0;

  for (const sample of samples) {
    if (sample.cacheKey.length > 0) {
      keys.add(sample.cacheKey);
    }
    const inputTokens = sanitizeTokenCount(sample.inputTokens);
    const cachedInputTokens = Math.min(sanitizeTokenCount(sample.cachedInputTokens), inputTokens);
    totalInput += inputTokens;
    totalCached += cachedInputTokens;
  }

  const uniqueKeys = keys.size;
  const repeatKeyRatePct = totalTurns > 1
    ? round1(((totalTurns - uniqueKeys) / totalTurns) * 100)
    : 0;
  const tokenCacheHitPct = totalInput > 0
    ? round1((totalCached / totalInput) * 100)
    : 0;
  const estimatedAvoidedTokens = Math.round(totalCached * 0.9);
  const health = tokenCacheHitPct >= 50
    ? "good"
    : tokenCacheHitPct >= 20
      ? "degraded"
      : "cold";

  return {
    totalTurns,
    uniqueKeys,
    repeatKeyRatePct,
    tokenCacheHitPct,
    estimatedAvoidedTokens,
    health,
  };
}
