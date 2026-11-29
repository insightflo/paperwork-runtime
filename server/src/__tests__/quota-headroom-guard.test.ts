import { describe, expect, it } from "vitest";
import { evaluateQuotaHeadroom } from "../services/quota-headroom-guard.js";

describe("evaluateQuotaHeadroom", () => {
  it("blocks when the quota limit is zero", () => {
    expect(evaluateQuotaHeadroom({
      usedTokens: 0,
      quotaLimitTokens: 0,
      estimatedRequestTokens: 1,
    })).toEqual({
      action: "block",
      projectedPct: 100,
      remainingAfterRequest: 0,
      reason: "zero_quota_limit",
    });
  });

  it("allows requests below the soft threshold", () => {
    expect(evaluateQuotaHeadroom({
      usedTokens: 100,
      quotaLimitTokens: 1000,
      estimatedRequestTokens: 100,
    })).toEqual({
      action: "allow",
      projectedPct: 20,
      remainingAfterRequest: 800,
      reason: "within_headroom",
    });
  });

  it("throttles requests between the soft and hard thresholds", () => {
    expect(evaluateQuotaHeadroom({
      usedTokens: 750,
      quotaLimitTokens: 1000,
      estimatedRequestTokens: 100,
    })).toEqual({
      action: "throttle",
      projectedPct: 85,
      remainingAfterRequest: 150,
      reason: "soft_threshold_reached",
    });
  });

  it("blocks requests at the hard threshold", () => {
    expect(evaluateQuotaHeadroom({
      usedTokens: 900,
      quotaLimitTokens: 1000,
      estimatedRequestTokens: 50,
    })).toEqual({
      action: "block",
      projectedPct: 95,
      remainingAfterRequest: 50,
      reason: "hard_threshold_reached",
    });
  });

  it("blocks requests exceeding the quota limit", () => {
    expect(evaluateQuotaHeadroom({
      usedTokens: 900,
      quotaLimitTokens: 1000,
      estimatedRequestTokens: 200,
    })).toEqual({
      action: "block",
      projectedPct: 110,
      remainingAfterRequest: 0,
      reason: "exceeds_quota_limit",
    });
  });

  it("uses custom soft and hard thresholds", () => {
    expect(evaluateQuotaHeadroom({
      usedTokens: 500,
      quotaLimitTokens: 1000,
      estimatedRequestTokens: 100,
      softThresholdPct: 50,
      hardThresholdPct: 70,
    })).toEqual({
      action: "throttle",
      projectedPct: 60,
      remainingAfterRequest: 400,
      reason: "soft_threshold_reached",
    });
  });

  it("sanitizes negative, fractional, and non-finite token counts", () => {
    expect(evaluateQuotaHeadroom({
      usedTokens: -10,
      quotaLimitTokens: 1000.9,
      estimatedRequestTokens: Number.NaN,
    })).toEqual({
      action: "allow",
      projectedPct: 0,
      remainingAfterRequest: 1000,
      reason: "within_headroom",
    });

    expect(evaluateQuotaHeadroom({
      usedTokens: 0,
      quotaLimitTokens: Number.NaN,
      estimatedRequestTokens: 1,
    })).toEqual({
      action: "block",
      projectedPct: 100,
      remainingAfterRequest: 0,
      reason: "zero_quota_limit",
    });
  });
});
