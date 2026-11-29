export interface CostLedgerEntry {
  dayIso: string;
  adapterType: string;
  usd: number;
  tokens: number;
}

export interface DailyCostBucket {
  dayIso: string;
  totalUsd: number;
  totalTokens: number;
  entries: number;
}

export interface CostLedgerSummary {
  totalUsd: number;
  totalTokens: number;
  daily: DailyCostBucket[];
  peakDayIso: string | null;
  overDailyCapDays: string[];
}

type DailyCostAccumulator = {
  dayIso: string;
  totalUsd: number;
  totalTokens: number;
  entries: number;
};

const USD_ROUNDING_SCALE = 10_000;

function nonNegativeNumber(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function roundUsd(value: number): number {
  return Math.round((value + Number.EPSILON) * USD_ROUNDING_SCALE) / USD_ROUNDING_SCALE;
}

function compareStringsAscending(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function summarizeDailyCostLedger(
  entries: ReadonlyArray<CostLedgerEntry>,
  dailyUsdCap?: number,
): CostLedgerSummary {
  const days = new Map<string, DailyCostAccumulator>();
  let totalUsd = 0;
  let totalTokens = 0;

  for (const entry of entries) {
    const usd = nonNegativeNumber(entry.usd);
    const tokens = nonNegativeNumber(entry.tokens);

    totalUsd += usd;
    totalTokens += tokens;

    let day = days.get(entry.dayIso);
    if (!day) {
      day = {
        dayIso: entry.dayIso,
        totalUsd: 0,
        totalTokens: 0,
        entries: 0,
      };
      days.set(entry.dayIso, day);
    }

    day.totalUsd += usd;
    day.totalTokens += tokens;
    day.entries += 1;
  }

  const daily = Array.from(days.values())
    .map((day) => ({
      dayIso: day.dayIso,
      totalUsd: roundUsd(day.totalUsd),
      totalTokens: day.totalTokens,
      entries: day.entries,
    }))
    .sort((left, right) => compareStringsAscending(left.dayIso, right.dayIso));

  let peakDayIso: string | null = null;
  let peakTotalUsd = 0;
  for (const day of daily) {
    if (peakDayIso === null || day.totalUsd > peakTotalUsd) {
      peakDayIso = day.dayIso;
      peakTotalUsd = day.totalUsd;
    }
  }

  const positiveDailyCap = typeof dailyUsdCap === "number" && Number.isFinite(dailyUsdCap) && dailyUsdCap > 0
    ? dailyUsdCap
    : null;
  const overDailyCapDays: string[] = [];
  if (positiveDailyCap !== null) {
    for (const day of daily) {
      if (day.totalUsd > positiveDailyCap) overDailyCapDays.push(day.dayIso);
    }
  }

  return {
    totalUsd: roundUsd(totalUsd),
    totalTokens,
    daily,
    peakDayIso,
    overDailyCapDays,
  };
}
