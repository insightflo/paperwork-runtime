import { describe, expect, it } from "vitest";
import {
  DEFAULT_CRITICAL_HEADROOM_PCT,
  DEFAULT_DEFERRAL_HEADROOM_PCT,
  evaluateQuotaPreemption,
  type QuotaPreemptionInput,
} from "../services/quota-preemption-guard.js";

function evaluate(overrides: Partial<QuotaPreemptionInput> = {}) {
  return evaluateQuotaPreemption({
    priority: "background_periodic",
    remainingHeadroomPct: 50,
    ...overrides,
  });
}

describe("quota preemption guard constants", () => {
  it("exposes the default headroom thresholds", () => {
    expect(DEFAULT_DEFERRAL_HEADROOM_PCT).toBe(15);
    expect(DEFAULT_CRITICAL_HEADROOM_PCT).toBe(5);
  });
});

describe("evaluateQuotaPreemption", () => {
  it("always allows free local adapters before applying quota pressure", () => {
    expect(
      evaluate({
        remainingHeadroomPct: 0,
        isFreeLocalAdapter: true,
      }),
    ).toEqual({
      action: "allow",
      reason: "Free local adapter bypasses quota preemption",
      retryAfterSec: 0,
    });
  });

  it("always allows user-interactive wakeups", () => {
    expect(
      evaluate({
        priority: "user_interactive",
        remainingHeadroomPct: 0,
      }),
    ).toEqual({
      action: "allow",
      reason: "User-interactive wakeups are never quota-deferred",
      retryAfterSec: 0,
    });
  });

  it("reroutes oversight polls at the default deferral boundary", () => {
    expect(
      evaluate({
        priority: "oversight_poll",
        remainingHeadroomPct: 15,
      }),
    ).toEqual({
      action: "reroute_free_local",
      reason: "Oversight poll can use free local capacity",
      retryAfterSec: 0,
    });
  });

  it("allows oversight polls above the deferral boundary", () => {
    expect(
      evaluate({
        priority: "oversight_poll",
        remainingHeadroomPct: 15.01,
      }),
    ).toEqual({
      action: "allow",
      reason: "Quota headroom is sufficient for oversight polling",
      retryAfterSec: 0,
    });
  });

  it("uses a custom deferral threshold for oversight polls", () => {
    expect(
      evaluate({
        priority: "oversight_poll",
        remainingHeadroomPct: 18,
        deferralHeadroomPct: 20,
      }).action,
    ).toBe("reroute_free_local");
  });

  it("defers background work for 300 seconds at the critical boundary", () => {
    expect(evaluate({ remainingHeadroomPct: 5 })).toEqual({
      action: "defer",
      reason: "Quota headroom is critically low for background work",
      retryAfterSec: 300,
    });
  });

  it("defers background work for 60 seconds between critical and deferral boundaries", () => {
    expect(evaluate({ remainingHeadroomPct: 5.01 })).toEqual({
      action: "defer",
      reason: "Quota headroom is below the background deferral threshold",
      retryAfterSec: 60,
    });
    expect(evaluate({ remainingHeadroomPct: 15 })).toEqual({
      action: "defer",
      reason: "Quota headroom is below the background deferral threshold",
      retryAfterSec: 60,
    });
  });

  it("allows background work above the deferral boundary", () => {
    expect(evaluate({ remainingHeadroomPct: 15.01 })).toEqual({
      action: "allow",
      reason: "Quota headroom is sufficient",
      retryAfterSec: 0,
    });
  });

  it("uses custom critical and deferral thresholds for background work", () => {
    expect(
      evaluate({
        remainingHeadroomPct: 8,
        criticalHeadroomPct: 10,
        deferralHeadroomPct: 20,
      }),
    ).toEqual({
      action: "defer",
      reason: "Quota headroom is critically low for background work",
      retryAfterSec: 300,
    });
    expect(
      evaluate({
        remainingHeadroomPct: 18,
        criticalHeadroomPct: 10,
        deferralHeadroomPct: 20,
      }),
    ).toEqual({
      action: "defer",
      reason: "Quota headroom is below the background deferral threshold",
      retryAfterSec: 60,
    });
  });

  it("defers mission-critical work for 30 seconds at the critical boundary", () => {
    expect(
      evaluate({
        priority: "mission_critical",
        remainingHeadroomPct: 5,
      }),
    ).toEqual({
      action: "defer",
      reason: "Quota headroom is critically low for mission-critical work",
      retryAfterSec: 30,
    });
  });

  it("allows mission-critical work above the critical boundary", () => {
    expect(
      evaluate({
        priority: "mission_critical",
        remainingHeadroomPct: 5.01,
      }),
    ).toEqual({
      action: "allow",
      reason: "Quota headroom is sufficient",
      retryAfterSec: 0,
    });
  });

  it("uses a custom critical threshold for mission-critical work", () => {
    expect(
      evaluate({
        priority: "mission_critical",
        remainingHeadroomPct: 7,
        criticalHeadroomPct: 10,
      }).action,
    ).toBe("defer");
  });

  it("treats NaN remaining headroom as zero", () => {
    expect(
      evaluate({
        priority: "mission_critical",
        remainingHeadroomPct: Number.NaN,
      }),
    ).toEqual({
      action: "defer",
      reason: "Quota headroom is critically low for mission-critical work",
      retryAfterSec: 30,
    });
  });

  it("clamps negative remaining headroom to zero", () => {
    expect(
      evaluate({
        priority: "mission_critical",
        remainingHeadroomPct: -25,
      }),
    ).toEqual({
      action: "defer",
      reason: "Quota headroom is critically low for mission-critical work",
      retryAfterSec: 30,
    });
  });

  it("clamps remaining headroom over 100 to 100", () => {
    expect(
      evaluate({
        priority: "mission_critical",
        remainingHeadroomPct: 250,
      }),
    ).toEqual({
      action: "allow",
      reason: "Quota headroom is sufficient",
      retryAfterSec: 0,
    });
  });

  it("falls back to default thresholds when configured headrooms are NaN or infinite", () => {
    const nonFiniteOverrides = [
      { criticalHeadroomPct: Number.NaN, deferralHeadroomPct: Number.NaN },
      { criticalHeadroomPct: Number.POSITIVE_INFINITY, deferralHeadroomPct: Number.POSITIVE_INFINITY },
      { criticalHeadroomPct: Number.NEGATIVE_INFINITY, deferralHeadroomPct: Number.NEGATIVE_INFINITY },
    ];

    for (const overrides of nonFiniteOverrides) {
      expect(evaluate({
        priority: "background_periodic",
        remainingHeadroomPct: 10,
        ...overrides,
      })).toEqual({
        action: "defer",
        reason: "Quota headroom is below the background deferral threshold",
        retryAfterSec: 60,
      });
    }
  });

  it("normalizes inverted deferral and critical thresholds", () => {
    expect(
      evaluate({
        priority: "oversight_poll",
        remainingHeadroomPct: 15,
        deferralHeadroomPct: 10,
        criticalHeadroomPct: 20,
      }),
    ).toEqual({
      action: "reroute_free_local",
      reason: "Oversight poll can use free local capacity",
      retryAfterSec: 0,
    });
  });
});
