export const PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV = "PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT";
export const PROVIDER_BACKOFF_JITTER_MAX_PCT = 30;
export const PROVIDER_BACKOFF_MIN_SEC = 15;
export const PROVIDER_BACKOFF_MAX_SEC = 1200;

export function resolveProviderBackoffJitterPct(
  envRaw: string | undefined = process.env[PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV],
): number {
  if (envRaw === undefined || envRaw.trim() === "") return 0;
  const parsed = Number(envRaw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(PROVIDER_BACKOFF_JITTER_MAX_PCT, parsed);
}

export function applyOverloadCooldownJitter(
  baseSec: number,
  options?: {
    retryAfterMs?: number | null;
    jitterPct?: number | null;
    random?: () => number;
  },
): number {
  const rawRetryAfterMs = options?.retryAfterMs;
  const retryAfterFloorSec =
    typeof rawRetryAfterMs === "number" && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs > 0
      ? Math.min(PROVIDER_BACKOFF_MAX_SEC, Math.ceil(rawRetryAfterMs / 1000))
      : 0;
  const baselineSec = Math.max(baseSec, retryAfterFloorSec);

  const explicitPct = options?.jitterPct;
  const pct =
    typeof explicitPct === "number" && Number.isFinite(explicitPct)
      ? Math.min(PROVIDER_BACKOFF_JITTER_MAX_PCT, Math.max(0, explicitPct))
      : resolveProviderBackoffJitterPct();
  if (pct <= 0) return baselineSec;

  const rawRandom = options?.random ? options.random() : Math.random();
  const unit = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0.5;
  const factor = 1 + ((unit * 2 - 1) * pct) / 100;
  const floorSec = Math.max(PROVIDER_BACKOFF_MIN_SEC, retryAfterFloorSec);
  return Math.min(PROVIDER_BACKOFF_MAX_SEC, Math.max(floorSec, Math.round(baseSec * factor)));
}
