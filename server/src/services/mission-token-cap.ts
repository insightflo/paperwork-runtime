export const DEFAULT_SOFT_CAP_RATIO = 0.8;

export type MissionTokenCapAction =
  | "continue"
  | "downgrade_economy"
  | "pause_for_approval";

export interface MissionTokenCapInput {
  usedTokens: number;
  hardCapTokens: number;
  softCapRatio?: number;
  isFreeLocalAdapter?: boolean;
}

export interface MissionTokenCapDecision {
  action: MissionTokenCapAction;
  usagePct: number;
  remainingTokens: number;
  reason: string;
}

function normalizeSoftCapRatio(softCapRatio: number | undefined): number {
  const ratio = softCapRatio ?? DEFAULT_SOFT_CAP_RATIO;
  if (Number.isNaN(ratio)) return DEFAULT_SOFT_CAP_RATIO;
  if (ratio <= 0) return Number.MIN_VALUE;
  if (ratio > 1) return 1;
  return ratio;
}

export function evaluateMissionTokenCap(input: MissionTokenCapInput): MissionTokenCapDecision {
  const usedTokens = input.usedTokens < 0 || Number.isNaN(input.usedTokens) ? 0 : input.usedTokens;

  if (input.hardCapTokens <= 0 || !Number.isFinite(input.hardCapTokens)) {
    return {
      action: "continue",
      usagePct: 0,
      remainingTokens: Number.POSITIVE_INFINITY,
      reason: "uncapped",
    };
  }

  const remainingTokens = Math.max(0, input.hardCapTokens - usedTokens);
  const usagePct = Math.round((usedTokens / input.hardCapTokens) * 1000) / 10;

  if (input.isFreeLocalAdapter === true) {
    return {
      action: "continue",
      usagePct,
      remainingTokens,
      reason: "free_local_adapter_exempt",
    };
  }

  if (usedTokens >= input.hardCapTokens) {
    return {
      action: "pause_for_approval",
      usagePct,
      remainingTokens,
      reason: "hard_token_cap_reached",
    };
  }

  const softCapRatio = normalizeSoftCapRatio(input.softCapRatio);
  if (usedTokens / input.hardCapTokens >= softCapRatio) {
    return {
      action: "downgrade_economy",
      usagePct,
      remainingTokens,
      reason: "soft_token_cap_reached",
    };
  }

  return {
    action: "continue",
    usagePct,
    remainingTokens,
    reason: "within_token_budget",
  };
}
