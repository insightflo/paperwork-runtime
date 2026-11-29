export interface RunTelemetryRecord {
  adapterType: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  isFreeLocal?: boolean;
}

export interface AdapterRollupRow {
  adapterType: string;
  runs: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  cacheHitPct: number;
}

export interface RunTelemetryRollup {
  totalRuns: number;
  totalTokens: number;
  overallCacheHitPct: number;
  freeLocalRunSharePct: number;
  byAdapter: AdapterRollupRow[];
}

interface AdapterAccumulator {
  adapterType: string;
  runs: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
}

function sanitizeTokenCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function percentage(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return round1((numerator / denominator) * 100);
}

function compareAdapterTypes(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function createAccumulator(adapterType: string): AdapterAccumulator {
  return {
    adapterType,
    runs: 0,
    totalInputTokens: 0,
    totalCachedInputTokens: 0,
    totalOutputTokens: 0,
  };
}

export function rollupRunTokenTelemetry(
  records: ReadonlyArray<RunTelemetryRecord>,
): RunTelemetryRollup {
  const adapters = new Map<string, AdapterAccumulator>();
  let totalRuns = 0;
  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let totalOutputTokens = 0;
  let freeLocalRuns = 0;

  for (const record of records) {
    const inputTokens = sanitizeTokenCount(record.inputTokens);
    const cachedInputTokens = Math.min(
      sanitizeTokenCount(record.cachedInputTokens),
      inputTokens,
    );
    const outputTokens = sanitizeTokenCount(record.outputTokens);
    const adapterType = record.adapterType.trim() || "unknown";

    let adapter = adapters.get(adapterType);
    if (!adapter) {
      adapter = createAccumulator(adapterType);
      adapters.set(adapterType, adapter);
    }

    adapter.runs += 1;
    adapter.totalInputTokens += inputTokens;
    adapter.totalCachedInputTokens += cachedInputTokens;
    adapter.totalOutputTokens += outputTokens;

    totalRuns += 1;
    totalInputTokens += inputTokens;
    totalCachedInputTokens += cachedInputTokens;
    totalOutputTokens += outputTokens;
    if (record.isFreeLocal === true) freeLocalRuns += 1;
  }

  const byAdapter = Array.from(adapters.values())
    .map((adapter): AdapterRollupRow => ({
      adapterType: adapter.adapterType,
      runs: adapter.runs,
      totalInputTokens: adapter.totalInputTokens,
      totalCachedInputTokens: adapter.totalCachedInputTokens,
      totalOutputTokens: adapter.totalOutputTokens,
      cacheHitPct: percentage(adapter.totalCachedInputTokens, adapter.totalInputTokens),
    }))
    .sort((a, b) => {
      const tokenDelta =
        b.totalInputTokens + b.totalOutputTokens - (a.totalInputTokens + a.totalOutputTokens);
      return tokenDelta !== 0 ? tokenDelta : compareAdapterTypes(a.adapterType, b.adapterType);
    });

  return {
    totalRuns,
    totalTokens: totalInputTokens + totalOutputTokens,
    overallCacheHitPct: percentage(totalCachedInputTokens, totalInputTokens),
    freeLocalRunSharePct: percentage(freeLocalRuns, totalRuns),
    byAdapter,
  };
}
