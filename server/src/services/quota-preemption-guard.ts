export const DEFAULT_DEFERRAL_HEADROOM_PCT = 15;
export const DEFAULT_CRITICAL_HEADROOM_PCT = 5;

export type WakeupPriorityClass =
  | "user_interactive"
  | "mission_critical"
  | "background_periodic"
  | "oversight_poll";

export interface QuotaPreemptionInput {
  priority: WakeupPriorityClass;
  remainingHeadroomPct: number;
  isFreeLocalAdapter?: boolean;
  deferralHeadroomPct?: number;
  criticalHeadroomPct?: number;
}

export interface QuotaPreemptionDecision {
  action: "allow" | "defer" | "reroute_free_local";
  reason: string;
  retryAfterSec: number;
}

function clampRemainingHeadroomPct(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function sanitizeConfiguredHeadroomPct(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function allow(reason: string): QuotaPreemptionDecision {
  return { action: "allow", reason, retryAfterSec: 0 };
}

function defer(reason: string, retryAfterSec: number): QuotaPreemptionDecision {
  return { action: "defer", reason, retryAfterSec };
}

export function evaluateQuotaPreemption(input: QuotaPreemptionInput): QuotaPreemptionDecision {
  if (input.isFreeLocalAdapter === true) {
    return allow("Free local adapter bypasses quota preemption");
  }

  const remainingHeadroomPct = clampRemainingHeadroomPct(input.remainingHeadroomPct);
  const criticalHeadroomPct = sanitizeConfiguredHeadroomPct(input.criticalHeadroomPct, DEFAULT_CRITICAL_HEADROOM_PCT);
  const configuredDeferralHeadroomPct = sanitizeConfiguredHeadroomPct(input.deferralHeadroomPct, DEFAULT_DEFERRAL_HEADROOM_PCT);
  const deferralHeadroomPct = Math.max(configuredDeferralHeadroomPct, criticalHeadroomPct);

  switch (input.priority) {
    case "user_interactive":
      return allow("User-interactive wakeups are never quota-deferred");
    case "oversight_poll":
      if (remainingHeadroomPct <= deferralHeadroomPct) {
        return {
          action: "reroute_free_local",
          reason: "Oversight poll can use free local capacity",
          retryAfterSec: 0,
        };
      }
      return allow("Quota headroom is sufficient for oversight polling");
    case "background_periodic":
      if (remainingHeadroomPct <= criticalHeadroomPct) {
        return defer("Quota headroom is critically low for background work", 300);
      }
      if (remainingHeadroomPct <= deferralHeadroomPct) {
        return defer("Quota headroom is below the background deferral threshold", 60);
      }
      return allow("Quota headroom is sufficient");
    case "mission_critical":
      if (remainingHeadroomPct <= criticalHeadroomPct) {
        return defer("Quota headroom is critically low for mission-critical work", 30);
      }
      return allow("Quota headroom is sufficient");
  }
}
