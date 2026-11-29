import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALERT_COOLDOWN_MS,
  evaluateBudgetAlertDelivery,
  type BudgetAlertEvent,
  type PriorAlertState,
} from "../services/budget-alert-router.js";

function alertEvent(overrides: Partial<BudgetAlertEvent> = {}): BudgetAlertEvent {
  return {
    scopeKey: "company-1:budget",
    severity: "warn",
    message: "Token budget warning",
    timestampMs: 100_000,
    ...overrides,
  };
}

function priorAlert(overrides: Partial<PriorAlertState> = {}): PriorAlertState {
  return {
    lastSentAtMs: 100_000,
    lastSeverity: "warn",
    ...overrides,
  };
}

describe("evaluateBudgetAlertDelivery", () => {
  it("delivers the first alert for a scope", () => {
    const event = alertEvent();

    const decision = evaluateBudgetAlertDelivery(event, null);

    expect(decision).toEqual({
      deliver: true,
      escalated: false,
      suppressedByCooldown: false,
      nextState: {
        lastSentAtMs: event.timestampMs,
        lastSeverity: "warn",
      },
    });
  });

  it("suppresses a repeated alert inside the cooldown window", () => {
    const prior = priorAlert();
    const event = alertEvent({
      timestampMs: prior.lastSentAtMs + DEFAULT_ALERT_COOLDOWN_MS - 1,
    });

    const decision = evaluateBudgetAlertDelivery(event, prior);

    expect(decision).toEqual({
      deliver: false,
      escalated: false,
      suppressedByCooldown: true,
      nextState: prior,
    });
    expect(decision.nextState).toBe(prior);
  });

  it("delivers a repeated alert once the cooldown expires", () => {
    const prior = priorAlert();
    const event = alertEvent({
      timestampMs: prior.lastSentAtMs + DEFAULT_ALERT_COOLDOWN_MS,
    });

    const decision = evaluateBudgetAlertDelivery(event, prior);

    expect(decision).toEqual({
      deliver: true,
      escalated: false,
      suppressedByCooldown: false,
      nextState: {
        lastSentAtMs: event.timestampMs,
        lastSeverity: "warn",
      },
    });
  });

  it("lets warn-to-critical escalation bypass the cooldown", () => {
    const prior = priorAlert({ lastSeverity: "warn" });
    const event = alertEvent({
      severity: "critical",
      message: "Token budget critical",
      timestampMs: prior.lastSentAtMs + 1,
    });

    const decision = evaluateBudgetAlertDelivery(event, prior);

    expect(decision).toEqual({
      deliver: true,
      escalated: true,
      suppressedByCooldown: false,
      nextState: {
        lastSentAtMs: event.timestampMs,
        lastSeverity: "critical",
      },
    });
  });

  it("does not treat critical-to-warn as an escalation", () => {
    const prior = priorAlert({ lastSeverity: "critical" });
    const insideCooldown = alertEvent({
      timestampMs: prior.lastSentAtMs + DEFAULT_ALERT_COOLDOWN_MS - 1,
    });

    const suppressed = evaluateBudgetAlertDelivery(insideCooldown, prior);

    expect(suppressed).toEqual({
      deliver: false,
      escalated: false,
      suppressedByCooldown: true,
      nextState: prior,
    });

    const afterCooldown = alertEvent({
      timestampMs: prior.lastSentAtMs + DEFAULT_ALERT_COOLDOWN_MS,
    });
    const delivered = evaluateBudgetAlertDelivery(afterCooldown, prior);

    expect(delivered.deliver).toBe(true);
    expect(delivered.escalated).toBe(false);
    expect(delivered.nextState).toEqual({
      lastSentAtMs: afterCooldown.timestampMs,
      lastSeverity: "warn",
    });
  });
});
