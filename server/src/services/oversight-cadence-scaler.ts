export const DEFAULT_BASE_INTERVAL_MS = 60_000;
export const DEFAULT_MAX_INTERVAL_MS = 600_000;

export interface OversightCadenceInput {
  consecutiveIdleTicks: number;
  hasActiveIncident: boolean;
  remainingHeadroomPct: number;
  baseIntervalMs?: number;
  maxIntervalMs?: number;
}

export interface OversightCadenceDecision {
  nextIntervalMs: number;
  multiplier: number;
  reason: string;
}

function sanitizeConsecutiveIdleTicks(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function sanitizeRemainingHeadroomPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function sanitizeBaseIntervalMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_BASE_INTERVAL_MS;
  return Math.max(1_000, value);
}

function sanitizeMaxIntervalMs(value: number | undefined, baseIntervalMs: number): number {
  const fallback = Math.max(DEFAULT_MAX_INTERVAL_MS, baseIntervalMs);
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(baseIntervalMs, value);
}

export function computeAdaptiveOversightInterval(input: OversightCadenceInput): OversightCadenceDecision {
  const baseIntervalMs = sanitizeBaseIntervalMs(input.baseIntervalMs);
  const maxIntervalMs = sanitizeMaxIntervalMs(input.maxIntervalMs, baseIntervalMs);

  if (input.hasActiveIncident === true) {
    return {
      nextIntervalMs: baseIntervalMs,
      multiplier: 1,
      reason: "active_incident_fast_cadence",
    };
  }

  const consecutiveIdleTicks = sanitizeConsecutiveIdleTicks(input.consecutiveIdleTicks);
  const remainingHeadroomPct = sanitizeRemainingHeadroomPct(input.remainingHeadroomPct);
  let multiplier = Math.pow(2, Math.min(4, consecutiveIdleTicks));
  let reason = "idle_exponential_backoff";

  if (remainingHeadroomPct <= 20) {
    multiplier *= 2;
    reason = "idle_exponential_backoff_low_headroom_conservation";
  }

  return {
    nextIntervalMs: Math.min(maxIntervalMs, Math.round(baseIntervalMs * multiplier)),
    multiplier,
    reason,
  };
}
