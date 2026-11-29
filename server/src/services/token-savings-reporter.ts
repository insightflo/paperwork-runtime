export interface TokenOptimizationSample {
  strategy: string;
  baselineTokens: number;
  optimizedTokens: number;
  usdPerMillionTokens?: number;
}

export interface StrategySavingsBreakdown {
  strategy: string;
  sampleCount: number;
  baselineTokens: number;
  optimizedTokens: number;
  savedTokens: number;
  savingsPct: number;
  estimatedSavedUsd: number;
}

export interface TokenSavingsReport {
  totalBaselineTokens: number;
  totalOptimizedTokens: number;
  totalSavedTokens: number;
  overallSavingsPct: number;
  totalEstimatedSavedUsd: number;
  byStrategy: StrategySavingsBreakdown[];
}

const TOKENS_PER_MILLION = 1_000_000;
const UNKNOWN_STRATEGY = "unknown";

interface SanitizedTokenOptimizationSample {
  strategy: string;
  baselineTokens: number;
  optimizedTokens: number;
  savedTokens: number;
  estimatedSavedUsd: number;
}

interface MutableStrategySavingsAggregate {
  strategy: string;
  sampleCount: number;
  baselineTokens: number;
  optimizedTokens: number;
  savedTokens: number;
  estimatedSavedUsd: number;
}

function sanitizeNonNegativeFinite(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Object.is(value, -0) ? 0 : value;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function savingsPct(savedTokens: number, baselineTokens: number): number {
  if (baselineTokens === 0) return 0;
  return roundTo((savedTokens / baselineTokens) * 100, 1);
}

function sanitizeSample(
  sample: TokenOptimizationSample,
  defaultUsdPerMillion: number,
): SanitizedTokenOptimizationSample {
  const baselineTokens = sanitizeNonNegativeFinite(sample.baselineTokens);
  const optimizedTokens = sanitizeNonNegativeFinite(sample.optimizedTokens);
  const usdPerMillionTokens = sanitizeNonNegativeFinite(
    sample.usdPerMillionTokens ?? defaultUsdPerMillion,
  );
  const savedTokens = Math.max(0, baselineTokens - optimizedTokens);

  return {
    strategy: sample.strategy.trim() || UNKNOWN_STRATEGY,
    baselineTokens,
    optimizedTokens,
    savedTokens,
    estimatedSavedUsd: (savedTokens / TOKENS_PER_MILLION) * usdPerMillionTokens,
  };
}

function createEmptyAggregate(strategy: string): MutableStrategySavingsAggregate {
  return {
    strategy,
    sampleCount: 0,
    baselineTokens: 0,
    optimizedTokens: 0,
    savedTokens: 0,
    estimatedSavedUsd: 0,
  };
}

function compareStrategyAscending(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function buildTokenSavingsReport(
  samples: readonly TokenOptimizationSample[],
  defaultUsdPerMillion = 3,
): TokenSavingsReport {
  const sanitizedDefaultUsdPerMillion = sanitizeNonNegativeFinite(defaultUsdPerMillion);
  const aggregates = new Map<string, MutableStrategySavingsAggregate>();
  let totalBaselineTokens = 0;
  let totalOptimizedTokens = 0;
  let totalSavedTokens = 0;
  let totalEstimatedSavedUsd = 0;

  for (const sample of samples) {
    const sanitized = sanitizeSample(sample, sanitizedDefaultUsdPerMillion);
    const aggregate = aggregates.get(sanitized.strategy) ?? createEmptyAggregate(sanitized.strategy);

    aggregate.sampleCount += 1;
    aggregate.baselineTokens += sanitized.baselineTokens;
    aggregate.optimizedTokens += sanitized.optimizedTokens;
    aggregate.savedTokens += sanitized.savedTokens;
    aggregate.estimatedSavedUsd += sanitized.estimatedSavedUsd;
    aggregates.set(sanitized.strategy, aggregate);

    totalBaselineTokens += sanitized.baselineTokens;
    totalOptimizedTokens += sanitized.optimizedTokens;
    totalSavedTokens += sanitized.savedTokens;
    totalEstimatedSavedUsd += sanitized.estimatedSavedUsd;
  }

  const byStrategy = Array.from(aggregates.values())
    .map((aggregate) => ({
      strategy: aggregate.strategy,
      sampleCount: aggregate.sampleCount,
      baselineTokens: aggregate.baselineTokens,
      optimizedTokens: aggregate.optimizedTokens,
      savedTokens: aggregate.savedTokens,
      savingsPct: savingsPct(aggregate.savedTokens, aggregate.baselineTokens),
      estimatedSavedUsd: roundTo(aggregate.estimatedSavedUsd, 4),
    }))
    .sort((left, right) => {
      if (left.savedTokens !== right.savedTokens) {
        return left.savedTokens < right.savedTokens ? 1 : -1;
      }
      return compareStrategyAscending(left.strategy, right.strategy);
    });

  return {
    totalBaselineTokens,
    totalOptimizedTokens,
    totalSavedTokens,
    overallSavingsPct: savingsPct(totalSavedTokens, totalBaselineTokens),
    totalEstimatedSavedUsd: roundTo(totalEstimatedSavedUsd, 4),
    byStrategy,
  };
}
