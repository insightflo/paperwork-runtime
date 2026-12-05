export const DEFAULT_QUEUE_PROMOTION_INTERVAL_MS = 15_000;
export const QUEUE_PROMOTION_INTERVAL_FLOOR_MS = 5_000;
export const QUEUE_PROMOTION_INTERVAL_CEILING_MS = 300_000;
export const PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS_ENV = "PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS";

type PromotionLogger = {
  warn(message: string): void;
};

export function clampQueuePromotionIntervalMs(ms: number): number {
  return Math.min(Math.max(ms, QUEUE_PROMOTION_INTERVAL_FLOOR_MS), QUEUE_PROMOTION_INTERVAL_CEILING_MS);
}

/** Parse env string into 0 (disabled), positive integer ms, or null when invalid/unset. */
export function parseQueuePromotionIntervalMsEnv(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return null;
  const truncated = Math.trunc(parsed);
  if (truncated === 0) return 0;
  return truncated > 0 ? truncated : null;
}

/** Resolve queued-run promotion cadence (0 disables; positive values clamp to [5s, 300s]). */
export function resolveQueuePromotionIntervalMs(
  explicitMs: number | undefined,
  envRaw: string | undefined,
  logger?: PromotionLogger,
): number {
  if (explicitMs !== undefined) {
    if (!Number.isFinite(explicitMs)) return DEFAULT_QUEUE_PROMOTION_INTERVAL_MS;
    const truncated = Math.trunc(explicitMs);
    if (truncated <= 0) return 0;
    return clampQueuePromotionIntervalMs(truncated);
  }

  if (envRaw !== undefined && envRaw.trim() !== "") {
    const parsed = parseQueuePromotionIntervalMsEnv(envRaw);
    if (parsed === null) {
      logger?.warn(
        `Ignoring invalid ${PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS_ENV}=${JSON.stringify(envRaw)}; using default ${DEFAULT_QUEUE_PROMOTION_INTERVAL_MS}ms`,
      );
      return DEFAULT_QUEUE_PROMOTION_INTERVAL_MS;
    }
    return parsed === 0 ? 0 : clampQueuePromotionIntervalMs(parsed);
  }

  return DEFAULT_QUEUE_PROMOTION_INTERVAL_MS;
}
