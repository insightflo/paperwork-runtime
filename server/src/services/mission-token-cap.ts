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
  if (!Number.isFinite(ratio)) return DEFAULT_SOFT_CAP_RATIO;
  if (ratio <= 0) return 0;
  if (ratio > 1) return 1;
  return ratio;
}

function normalizeUsedTokens(usedTokens: number, hardCapTokens: number): number {
  if (Number.isNaN(usedTokens)) return 0;
  if (usedTokens === Number.POSITIVE_INFINITY) return hardCapTokens;
  if (!Number.isFinite(usedTokens)) return 0;
  return Math.max(0, usedTokens);
}

export function evaluateMissionTokenCap(input: MissionTokenCapInput): MissionTokenCapDecision {
  if (input.hardCapTokens <= 0 || !Number.isFinite(input.hardCapTokens)) {
    return {
      action: "continue",
      usagePct: 0,
      remainingTokens: Number.POSITIVE_INFINITY,
      reason: "uncapped",
    };
  }

  const usedTokens = normalizeUsedTokens(input.usedTokens, input.hardCapTokens);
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
  if (softCapRatio > 0 && usedTokens / input.hardCapTokens >= softCapRatio) {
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
