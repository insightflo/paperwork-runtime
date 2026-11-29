export const DEFAULT_ALERT_COOLDOWN_MS = 15 * 60 * 1000;

export type BudgetAlertSeverity = "warn" | "critical";

export interface BudgetAlertEvent {
  scopeKey: string;
  severity: BudgetAlertSeverity;
  message: string;
  timestampMs: number;
}

export interface PriorAlertState {
  lastSentAtMs: number;
  lastSeverity: BudgetAlertSeverity;
}

export interface BudgetAlertRouteDecision {
  deliver: boolean;
  escalated: boolean;
  suppressedByCooldown: boolean;
  nextState: PriorAlertState;
}

export function evaluateBudgetAlertDelivery(
  event: BudgetAlertEvent,
  prior: PriorAlertState | null,
  cooldownMs = DEFAULT_ALERT_COOLDOWN_MS,
): BudgetAlertRouteDecision {
  const escalated = prior?.lastSeverity === "warn" && event.severity === "critical";

  if (prior !== null && !escalated && event.timestampMs - prior.lastSentAtMs < cooldownMs) {
    return {
      deliver: false,
      escalated: false,
      suppressedByCooldown: true,
      nextState: prior,
    };
  }

  return {
    deliver: true,
    escalated,
    suppressedByCooldown: false,
    nextState: {
      lastSentAtMs: event.timestampMs,
      lastSeverity: event.severity,
    },
  };
}
