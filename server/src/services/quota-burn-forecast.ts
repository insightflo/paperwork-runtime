export interface QuotaBurnSample {
  tokens: number;
  durationMs: number;
}

export interface QuotaBurnForecastInput {
  remainingTokens: number;
  windowResetInMs: number;
  recentSamples: ReadonlyArray<QuotaBurnSample>;
}

export interface QuotaBurnForecastResult {
  tokensPerMinute: number;
  estimatedExhaustionMs: number | null;
  willExhaustBeforeReset: boolean;
  throttleAdvice: "none" | "mild" | "aggressive";
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function forecastQuotaExhaustion(input: QuotaBurnForecastInput): QuotaBurnForecastResult {
  let totalTokens = 0;
  let totalDurationMs = 0;

  for (const sample of input.recentSamples) {
    if (!isPositiveFinite(sample.tokens) || !isPositiveFinite(sample.durationMs)) continue;
    totalTokens += sample.tokens;
    totalDurationMs += sample.durationMs;
  }

  const tokensPerMinute = totalDurationMs === 0
    ? 0
    : Math.round((totalTokens / totalDurationMs) * 60_000 * 10) / 10;

  if (input.remainingTokens <= 0) {
    return {
      tokensPerMinute,
      estimatedExhaustionMs: 0,
      willExhaustBeforeReset: true,
      throttleAdvice: "aggressive",
    };
  }

  if (tokensPerMinute === 0) {
    return {
      tokensPerMinute,
      estimatedExhaustionMs: null,
      willExhaustBeforeReset: false,
      throttleAdvice: "none",
    };
  }

  const estimatedExhaustionMs = Math.round((input.remainingTokens / tokensPerMinute) * 60_000);
  const willExhaustBeforeReset = estimatedExhaustionMs < input.windowResetInMs;
  const throttleAdvice = estimatedExhaustionMs <= input.windowResetInMs * 0.5
    ? "aggressive"
    : willExhaustBeforeReset
      ? "mild"
      : "none";

  return {
    tokensPerMinute,
    estimatedExhaustionMs,
    willExhaustBeforeReset,
    throttleAdvice,
  };
}
