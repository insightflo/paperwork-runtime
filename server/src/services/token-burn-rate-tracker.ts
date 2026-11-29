export type TokenBurnSample = {
  timestampMs: number;
  tokens: number;
  costUsd?: number;
};

export type TokenBurnRateSummary = {
  sampleCount: number;
  windowMs: number;
  totalTokens: number;
  totalCostUsd: number;
  tokensPerMinute: number;
  costPerMinuteUsd: number;
  estimatedMinutesToExhaustion: number | null;
};

type NormalizedTokenBurnSample = {
  timestampMs: number;
  tokens: number;
  costUsd: number;
};

function sanitizeNonNegative(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function positiveFiniteOrNull(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

export function computeTokenBurnRate(
  samples: readonly TokenBurnSample[],
  options: {
    windowMs?: number;
    remainingBudgetTokens?: number;
    nowMs?: number;
  } = {},
): TokenBurnRateSummary {
  const validSamples: NormalizedTokenBurnSample[] = samples
    .filter((sample) => Number.isFinite(sample.timestampMs))
    .map((sample) => ({
      timestampMs: sample.timestampMs,
      tokens: sanitizeNonNegative(sample.tokens),
      costUsd: sanitizeNonNegative(sample.costUsd),
    }));

  const windowMsOption = positiveFiniteOrNull(options.windowMs);
  let retainedSamples = validSamples;

  if (windowMsOption !== null) {
    const maxTimestampMs = validSamples.reduce(
      (max, sample) => Math.max(max, sample.timestampMs),
      Number.NEGATIVE_INFINITY,
    );
    const effectiveNowMs = options.nowMs !== undefined && Number.isFinite(options.nowMs)
      ? options.nowMs
      : maxTimestampMs;
    const windowStartMs = effectiveNowMs - windowMsOption;
    retainedSamples = validSamples.filter((sample) => sample.timestampMs >= windowStartMs);
  }

  const sortedSamples = [...retainedSamples].sort((a, b) => a.timestampMs - b.timestampMs);
  const totalTokens = sortedSamples.reduce((sum, sample) => sum + sample.tokens, 0);
  const totalCostUsd = sortedSamples.reduce((sum, sample) => sum + sample.costUsd, 0);

  let spanMs = 0;
  if (windowMsOption !== null) {
    spanMs = windowMsOption;
  } else if (sortedSamples.length >= 2) {
    const first = sortedSamples[0];
    const last = sortedSamples[sortedSamples.length - 1];
    if (last.timestampMs > first.timestampMs) {
      spanMs = last.timestampMs - first.timestampMs;
    }
  }

  const tokensPerMinute = spanMs > 0 ? (totalTokens / spanMs) * 60_000 : 0;
  const costPerMinuteUsd = spanMs > 0 ? (totalCostUsd / spanMs) * 60_000 : 0;
  const estimatedMinutesToExhaustion = options.remainingBudgetTokens !== undefined
    && Number.isFinite(options.remainingBudgetTokens)
    && options.remainingBudgetTokens >= 0
    && tokensPerMinute > 0
    ? options.remainingBudgetTokens / tokensPerMinute
    : null;

  return {
    sampleCount: sortedSamples.length,
    windowMs: spanMs,
    totalTokens,
    totalCostUsd,
    tokensPerMinute,
    costPerMinuteUsd,
    estimatedMinutesToExhaustion,
  };
}
