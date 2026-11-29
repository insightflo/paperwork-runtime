export interface BurnProjectionInput {
  spentUsd: number;
  budgetCapUsd: number;
  elapsedHours: number;
  periodTotalHours: number;
}

export type BurnStatus = "on_track" | "elevated" | "projected_overrun" | "exhausted";

export interface BurnProjectionResult {
  burnRateUsdPerHour: number;
  projectedPeriodSpendUsd: number;
  remainingBudgetUsd: number;
  estimatedHoursToExhaustion: number | null;
  status: BurnStatus;
}

function sanitizeNonNegativeFinite(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function projectBudgetBurn(input: BurnProjectionInput): BurnProjectionResult {
  const spentUsd = sanitizeNonNegativeFinite(input.spentUsd);
  const budgetCapUsd = sanitizeNonNegativeFinite(input.budgetCapUsd);
  const elapsedHours = sanitizeNonNegativeFinite(input.elapsedHours);
  const periodTotalHours = sanitizeNonNegativeFinite(input.periodTotalHours);

  const remainingBudgetUsd = Math.max(0, round4(budgetCapUsd - spentUsd));
  const burnRateUsdPerHour = elapsedHours > 0
    ? round4(spentUsd / elapsedHours)
    : 0;
  const projectedPeriodSpendUsd = elapsedHours > 0
    ? round4((spentUsd / elapsedHours) * periodTotalHours)
    : spentUsd;
  const estimatedHoursToExhaustion = burnRateUsdPerHour > 0
    ? remainingBudgetUsd === 0
      ? 0
      : round2(remainingBudgetUsd / burnRateUsdPerHour)
    : null;

  let status: BurnStatus;
  if (budgetCapUsd === 0 || spentUsd >= budgetCapUsd) {
    status = "exhausted";
  } else if (projectedPeriodSpendUsd > budgetCapUsd) {
    status = "projected_overrun";
  } else if (projectedPeriodSpendUsd >= budgetCapUsd * 0.85) {
    status = "elevated";
  } else {
    status = "on_track";
  }

  return {
    burnRateUsdPerHour,
    projectedPeriodSpendUsd,
    remainingBudgetUsd,
    estimatedHoursToExhaustion,
    status,
  };
}
