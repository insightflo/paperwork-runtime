export interface AccountUsageWindow {
  usedPercent: number;
  windowDurationMins?: number | null;
  resetsAtEpochSec?: number | null;
}

export interface PoolCandidate {
  accountId: string;
  primary?: AccountUsageWindow | null;
  secondary?: AccountUsageWindow | null;
}

export type PoolStrategy = "earliest_reset" | "round_robin" | "manual";

export interface PickPoolAccountInput {
  candidates: readonly PoolCandidate[];
  currentAccountId?: string | null;
  strategy?: PoolStrategy;
  nowEpochSec?: number;
}

interface AccountHeadroomScore {
  accountId: string;
  originalIndex: number;
  eligible: boolean;
  minRemainingPct: number;
  minHeadroomMargin: number;
  soonestActiveResetSec: number;
}

export const INTRADAY_WINDOW_LIMIT_MINS = 720;
export const INTRADAY_RESERVE_PCT = 12;
export const MULTIDAY_RESERVE_PCT = 6;
export const UNKNOWN_DURATION_RESERVE_PCT = 12;
export const STICKY_RESET_HYSTERESIS_SEC = 300;

function reserveForDuration(durationMins: number | null | undefined): number {
  if (durationMins === null || durationMins === undefined) return UNKNOWN_DURATION_RESERVE_PCT;
  return durationMins <= INTRADAY_WINDOW_LIMIT_MINS ? INTRADAY_RESERVE_PCT : MULTIDAY_RESERVE_PCT;
}

function scoreAccountCandidate(
  candidate: PoolCandidate,
  originalIndex: number,
  nowEpochSec: number,
): AccountHeadroomScore {
  const present = [candidate.primary, candidate.secondary].filter(
    (w): w is AccountUsageWindow => w !== null && w !== undefined,
  );
  let minRemainingPct = 100;
  let minHeadroomMargin = 100;
  let soonestActiveResetSec = Number.POSITIVE_INFINITY;

  for (const win of present) {
    const resetAt = win.resetsAtEpochSec ?? null;
    const expired = resetAt !== null && resetAt <= nowEpochSec;
    const remainingPct = expired ? 100 : Math.max(0, Math.min(100, 100 - win.usedPercent));
    const margin = remainingPct - reserveForDuration(win.windowDurationMins);
    if (remainingPct < minRemainingPct) minRemainingPct = remainingPct;
    if (margin < minHeadroomMargin) minHeadroomMargin = margin;
    if (!expired && resetAt !== null && resetAt < soonestActiveResetSec) {
      soonestActiveResetSec = resetAt;
    }
  }

  return {
    accountId: candidate.accountId,
    originalIndex,
    eligible: minHeadroomMargin > 0,
    minRemainingPct,
    minHeadroomMargin,
    soonestActiveResetSec,
  };
}

export function pickPoolAccount(input: PickPoolAccountInput): string | null {
  const { candidates, currentAccountId = null, strategy = "earliest_reset" } = input;
  if (candidates.length === 0) return null;

  if (strategy === "manual") {
    const found = currentAccountId && candidates.some((c) => c.accountId === currentAccountId);
    return found ? currentAccountId : candidates[0].accountId;
  }

  const nowEpochSec = input.nowEpochSec ?? Math.floor(Date.now() / 1000);
  const scores = candidates.map((c, idx) => scoreAccountCandidate(c, idx, nowEpochSec));
  const eligible = scores.filter((s) => s.eligible);

  if (strategy === "round_robin") {
    const ring = eligible.length > 0 ? eligible : scores;
    const idx = currentAccountId ? ring.findIndex((s) => s.accountId === currentAccountId) : -1;
    return ring[(idx + 1) % ring.length].accountId;
  }

  if (eligible.length > 0) {
    const ranked = [...eligible].sort(
      (a, b) =>
        a.soonestActiveResetSec - b.soonestActiveResetSec ||
        b.minHeadroomMargin - a.minHeadroomMargin ||
        a.originalIndex - b.originalIndex,
    );
    const top = ranked[0];
    const current = currentAccountId
      ? eligible.find((s) => s.accountId === currentAccountId)
      : undefined;
    if (
      current &&
      (current.soonestActiveResetSec === top.soonestActiveResetSec ||
        current.soonestActiveResetSec - top.soonestActiveResetSec < STICKY_RESET_HYSTERESIS_SEC)
    ) {
      return current.accountId;
    }
    return top.accountId;
  }

  const bestFallback = [...scores].sort((a, b) => {
    if (b.minRemainingPct !== a.minRemainingPct) return b.minRemainingPct - a.minRemainingPct;
    if (a.accountId === currentAccountId) return -1;
    if (b.accountId === currentAccountId) return 1;
    return a.originalIndex - b.originalIndex;
  })[0];
  return bestFallback.accountId;
}

export function filterVisibleModels<T extends string>(
  models: readonly T[],
  hiddenModels?: readonly string[],
): T[] {
  if (!hiddenModels || hiddenModels.length === 0) return [...models];
  const hidden = new Set(hiddenModels.map((m) => m.trim().toLowerCase()).filter(Boolean));
  return models.filter((model) => !hidden.has(model.trim().toLowerCase()));
}
