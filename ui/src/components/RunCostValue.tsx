import { cn } from "@/lib/utils";

/**
 * Run cost pricing resolution (P0-22).
 *
 * Heartbeat runs persist `costUsd: null` together with
 * `costPricingStatus: "unknown"` when the provider/model price is unknown.
 * Those runs must render an em dash badge ("가격 미정") instead of `$0.00`.
 * Explicit zero pricing (`"zero"`, billingType `subscription_included`, or a
 * numeric `0` without `"unknown"`) keeps numeric formatting, and `"partial"`
 * priced runs keep their number.
 */

export type RunCostPricingStatus = "unknown" | "zero" | "exact" | "partial" | "unavailable";

export interface RunCostPricing {
  status: RunCostPricingStatus;
  costUsd: number | null;
}

export interface RunCostSource {
  usageJson?: Record<string, unknown> | null;
  resultJson?: Record<string, unknown> | null;
}

export const UNKNOWN_COST_GLYPH = "—";
export const UNKNOWN_COST_LABEL = "가격 미정";
export const UNKNOWN_COST_STATUS_ATTR = "unknown";

const COST_KEYS = ["costUsd", "cost_usd", "total_cost_usd"] as const;

/** Numeric cost, explicit `null`, or `undefined` when the payload omits one. */
function readCostValue(payload: Record<string, unknown> | null | undefined): number | null | undefined {
  if (!payload) return undefined;
  for (const key of COST_KEYS) {
    if (!(key in payload)) continue;
    const value = payload[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    return null;
  }
  return undefined;
}

function readPricingStatus(payload: Record<string, unknown> | null | undefined): string | null {
  const value = payload?.costPricingStatus;
  return typeof value === "string" ? value : null;
}

function isSubscriptionIncluded(source: RunCostSource): boolean {
  return (
    source.usageJson?.billingType === "subscription_included" ||
    source.resultJson?.billingType === "subscription_included"
  );
}

export function resolveRunCostPricing(source: RunCostSource | null | undefined): RunCostPricing {
  if (!source) return { status: "unavailable", costUsd: null };
  const status = readPricingStatus(source.usageJson) ?? readPricingStatus(source.resultJson);
  const usageCost = readCostValue(source.usageJson);
  const resultCost = readCostValue(source.resultJson);
  // Mirror `visibleRunCostUsd`: a non-zero usage cost wins, then a non-zero
  // result cost, then whatever numeric zero was persisted.
  const numeric =
    typeof usageCost === "number" && usageCost !== 0
      ? usageCost
      : typeof resultCost === "number"
        ? resultCost
        : typeof usageCost === "number"
          ? usageCost
          : null;

  // An explicit "unknown" wins even when the numeric fallback is 0.
  if (status === "unknown") return { status: "unknown", costUsd: numeric };
  if (status === "zero") return { status: "zero", costUsd: numeric ?? 0 };
  if (status === "partial" || status === "exact") {
    return numeric === null ? { status: "unknown", costUsd: null } : { status, costUsd: numeric };
  }
  if (isSubscriptionIncluded(source)) return { status: "zero", costUsd: 0 };
  if (numeric !== null) return { status: numeric === 0 ? "zero" : "exact", costUsd: numeric };
  // `costUsd: null` without a "zero" status means the price was never known.
  if (usageCost === null || resultCost === null) return { status: "unknown", costUsd: null };
  return { status: "unavailable", costUsd: null };
}

export function formatRunCostUsd(costUsd: number, fractionDigits = 2): string {
  if (!Number.isFinite(costUsd)) return UNKNOWN_COST_GLYPH;
  return `$${costUsd.toFixed(fractionDigits)}`;
}

export interface RunCostValueProps {
  run: RunCostSource | null | undefined;
  /** Decimal places for priced values (call sites historically used 3 or 4). */
  fractionDigits?: number;
  /**
   * Legacy rendering for zero/unavailable pricing. Omit to format the number
   * (`$0.00` style); pass `null` to render nothing; pass "-" to keep older
   * placeholders unchanged.
   */
  zeroLabel?: string | null;
  className?: string;
}

/**
 * Renders a run cost. Unknown pricing shows a subtle em dash badge; explicit
 * zero and priced costs keep numeric formatting.
 */
export function RunCostValue({ run, fractionDigits = 2, zeroLabel, className }: RunCostValueProps) {
  const pricing = resolveRunCostPricing(run);

  if (pricing.status === "unknown") {
    return (
      <span
        data-pricing-status={UNKNOWN_COST_STATUS_ATTR}
        title={UNKNOWN_COST_LABEL}
        aria-label={UNKNOWN_COST_LABEL}
        className={cn("text-muted-foreground", className)}
      >
        {UNKNOWN_COST_GLYPH}
      </span>
    );
  }

  // A run that reported no cost data at all is not the same as an explicitly
  // zero-priced run: render the caller placeholder (or nothing), never `$0.00`.
  if (pricing.status === "unavailable") {
    if (zeroLabel === undefined || zeroLabel === null) return null;
    return (
      <span data-pricing-status={pricing.status} className={className}>
        {zeroLabel}
      </span>
    );
  }

  if (pricing.status === "zero") {
    if (zeroLabel === null) return null;
    return (
      <span data-pricing-status={pricing.status} className={className}>
        {zeroLabel ?? formatRunCostUsd(pricing.costUsd ?? 0, fractionDigits)}
      </span>
    );
  }

  return (
    <span data-pricing-status={pricing.status} className={className}>
      {formatRunCostUsd(pricing.costUsd ?? 0, fractionDigits)}
    </span>
  );
}
