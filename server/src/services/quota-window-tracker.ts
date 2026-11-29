export interface QuotaUsageEvent {
  timestampMs: number;
  tokens: number;
}

export interface SlidingQuotaInput {
  events: ReadonlyArray<QuotaUsageEvent>;
  nowMs: number;
  windowMs: number;
  windowLimitTokens: number;
}

export interface SlidingQuotaSnapshot {
  usedTokens: number;
  remainingTokens: number;
  headroomPct: number;
  activeEventCount: number;
  nextExpiryInMs: number | null;
}

function roundToOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampPercentage(value: number): number {
  return Math.min(100, Math.max(0, value));
}

export function computeSlidingQuotaUsage(input: SlidingQuotaInput): SlidingQuotaSnapshot {
  const windowStartMs = input.nowMs - input.windowMs;
  let usedTokens = 0;
  let activeEventCount = 0;
  let earliestActiveTimestampMs: number | null = null;

  for (const event of input.events) {
    const isActive =
      Number.isFinite(event.tokens) &&
      event.tokens > 0 &&
      event.timestampMs > windowStartMs &&
      event.timestampMs <= input.nowMs;

    if (!isActive) continue;

    usedTokens += event.tokens;
    activeEventCount += 1;
    if (earliestActiveTimestampMs === null || event.timestampMs < earliestActiveTimestampMs) {
      earliestActiveTimestampMs = event.timestampMs;
    }
  }

  const remainingTokens = Math.max(0, input.windowLimitTokens - usedTokens);
  const rawHeadroomPct = input.windowLimitTokens <= 0
    ? 100
    : (remainingTokens / input.windowLimitTokens) * 100;
  const roundedHeadroomPct = roundToOneDecimal(rawHeadroomPct);
  const headroomPct = Number.isFinite(roundedHeadroomPct)
    ? clampPercentage(roundedHeadroomPct)
    : 100;

  return {
    usedTokens,
    remainingTokens,
    headroomPct,
    activeEventCount,
    nextExpiryInMs: earliestActiveTimestampMs === null
      ? null
      : earliestActiveTimestampMs + input.windowMs - input.nowMs,
  };
}
