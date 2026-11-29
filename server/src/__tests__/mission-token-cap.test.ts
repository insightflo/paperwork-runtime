import { describe, expect, it } from "vitest";
import {
  DEFAULT_SOFT_CAP_RATIO,
  evaluateMissionTokenCap,
} from "../services/mission-token-cap.js";

describe("evaluateMissionTokenCap", () => {
  it("treats a non-positive hard cap as uncapped", () => {
    expect(evaluateMissionTokenCap({ usedTokens: 500, hardCapTokens: 0 })).toEqual({
      action: "continue",
      usagePct: 0,
      remainingTokens: Number.POSITIVE_INFINITY,
      reason: "uncapped",
    });
  });

  it("treats a non-finite hard cap as uncapped", () => {
    for (const hardCapTokens of [Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(evaluateMissionTokenCap({ usedTokens: 500, hardCapTokens })).toEqual({
        action: "continue",
        usagePct: 0,
        remainingTokens: Number.POSITIVE_INFINITY,
        reason: "uncapped",
      });
    }
  });

  it("continues when usage is within the token budget", () => {
    expect(evaluateMissionTokenCap({ usedTokens: 250, hardCapTokens: 1_000 })).toEqual({
      action: "continue",
      usagePct: 25,
      remainingTokens: 750,
      reason: "within_token_budget",
    });
  });

  it("downgrades to economy exactly at the default soft cap boundary", () => {
    expect(DEFAULT_SOFT_CAP_RATIO).toBe(0.8);
    expect(evaluateMissionTokenCap({ usedTokens: 800, hardCapTokens: 1_000 })).toEqual({
      action: "downgrade_economy",
      usagePct: 80,
      remainingTokens: 200,
      reason: "soft_token_cap_reached",
    });
  });

  it("honors a custom soft cap ratio", () => {
    expect(
      evaluateMissionTokenCap({
        usedTokens: 500,
        hardCapTokens: 1_000,
        softCapRatio: 0.5,
      }),
    ).toEqual({
      action: "downgrade_economy",
      usagePct: 50,
      remainingTokens: 500,
      reason: "soft_token_cap_reached",
    });
  });

  it("pauses for approval exactly at the hard cap boundary", () => {
    expect(evaluateMissionTokenCap({ usedTokens: 1_000, hardCapTokens: 1_000 })).toEqual({
      action: "pause_for_approval",
      usagePct: 100,
      remainingTokens: 0,
      reason: "hard_token_cap_reached",
    });
  });

  it("pauses for approval when usage exceeds the hard cap", () => {
    expect(evaluateMissionTokenCap({ usedTokens: 1_200, hardCapTokens: 1_000 })).toEqual({
      action: "pause_for_approval",
      usagePct: 120,
      remainingTokens: 0,
      reason: "hard_token_cap_reached",
    });
  });

  it("exempts free local adapters even beyond the hard cap", () => {
    expect(
      evaluateMissionTokenCap({
        usedTokens: 2_000,
        hardCapTokens: 1_000,
        isFreeLocalAdapter: true,
      }),
    ).toEqual({
      action: "continue",
      usagePct: 200,
      remainingTokens: 0,
      reason: "free_local_adapter_exempt",
    });
  });

  it("sanitizes negative used tokens to zero", () => {
    expect(evaluateMissionTokenCap({ usedTokens: -50, hardCapTokens: 1_000 })).toEqual({
      action: "continue",
      usagePct: 0,
      remainingTokens: 1_000,
      reason: "within_token_budget",
    });
  });

  it("sanitizes NaN used tokens to zero", () => {
    expect(evaluateMissionTokenCap({ usedTokens: Number.NaN, hardCapTokens: 1_000 })).toEqual({
      action: "continue",
      usagePct: 0,
      remainingTokens: 1_000,
      reason: "within_token_budget",
    });
  });

  it("rounds usage percentage to one decimal place", () => {
    expect(evaluateMissionTokenCap({ usedTokens: 333, hardCapTokens: 1_000 })).toMatchObject({
      usagePct: 33.3,
      remainingTokens: 667,
    });
  });

  it("disables the soft cap when softCapRatio is zero or negative", () => {
    for (const softCapRatio of [0, -0.25]) {
      expect(
        evaluateMissionTokenCap({
          usedTokens: 1,
          hardCapTokens: 1_000,
          softCapRatio,
        }),
      ).toEqual({
        action: "continue",
        usagePct: 0.1,
        remainingTokens: 999,
        reason: "within_token_budget",
      });
    }
  });

  it("clamps infinite used tokens to the hard cap without infinite usage", () => {
    const decision = evaluateMissionTokenCap({
      usedTokens: Number.POSITIVE_INFINITY,
      hardCapTokens: 1_000,
    });

    expect(decision).toEqual({
      action: "pause_for_approval",
      usagePct: 100,
      remainingTokens: 0,
      reason: "hard_token_cap_reached",
    });
    expect(Number.isFinite(decision.usagePct)).toBe(true);
  });
});
