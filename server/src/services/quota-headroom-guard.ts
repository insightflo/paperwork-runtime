export interface QuotaHeadroomInput {
  usedTokens: number;
  quotaLimitTokens: number;
  estimatedRequestTokens: number;
  softThresholdPct?: number;
  hardThresholdPct?: number;
}

export type QuotaHeadroomAction = "allow" | "throttle" | "block";

export interface QuotaHeadroomDecision {
  action: QuotaHeadroomAction;
  projectedPct: number;
  remainingAfterRequest: number;
  reason: string;
}

function sanitizeTokenCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function evaluateQuotaHeadroom(input: QuotaHeadroomInput): QuotaHeadroomDecision {
  const used = sanitizeTokenCount(input.usedTokens);
  const limit = sanitizeTokenCount(input.quotaLimitTokens);
  const est = sanitizeTokenCount(input.estimatedRequestTokens);
  const soft = Math.min(100, Math.max(0, input.softThresholdPct ?? 80));
  const hard = Math.min(100, Math.max(soft, input.hardThresholdPct ?? 95));

  if (limit === 0) {
    return {
      action: "block",
      projectedPct: 100,
      remainingAfterRequest: 0,
      reason: "zero_quota_limit",
    };
  }

  const projected = used + est;
  const projectedPct = Math.round((projected / limit) * 1000) / 10;
  const remainingAfterRequest = Math.max(0, limit - projected);

  if (projected > limit || projectedPct >= hard) {
    return {
      action: "block",
      projectedPct,
      remainingAfterRequest,
      reason: projected > limit ? "exceeds_quota_limit" : "hard_threshold_reached",
    };
  }

  if (projectedPct >= soft) {
    return {
      action: "throttle",
      projectedPct,
      remainingAfterRequest,
      reason: "soft_threshold_reached",
    };
  }

  return {
    action: "allow",
    projectedPct,
    remainingAfterRequest,
    reason: "within_headroom",
  };
}
