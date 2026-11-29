export type OutputTaskKind =
  | "classify"
  | "oversight"
  | "validate"
  | "summarize"
  | "implement"
  | "report";

export const DEFAULT_OUTPUT_TOKEN_CAPS: Record<OutputTaskKind, number> = Object.freeze({
  classify: 256,
  oversight: 512,
  validate: 768,
  summarize: 1024,
  implement: 4096,
  report: 4096,
});

export interface ResponseLengthCapInput {
  taskKind: OutputTaskKind;
  remainingBudgetTokens?: number;
  budgetPressure?: "normal" | "elevated" | "critical";
  hardModelMaxTokens?: number;
}

export interface ResponseLengthCapResult {
  maxOutputTokens: number;
  scaledForBudget: boolean;
  reason: string;
}

function isFiniteNumber(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeTokenCount(value: number): number {
  return Math.max(0, Math.floor(value));
}

export function computeAdaptiveMaxOutputTokens(
  input: ResponseLengthCapInput,
): ResponseLengthCapResult {
  const baseOutputTokens = DEFAULT_OUTPUT_TOKEN_CAPS[input.taskKind];
  const budgetPressure = input.budgetPressure ?? "normal";
  const pressureScale = budgetPressure === "critical"
    ? 0.5
    : budgetPressure === "elevated"
      ? 0.75
      : 1;
  const pressureScaledTokens = baseOutputTokens * pressureScale;
  const remainingBudgetTokens = isFiniteNumber(input.remainingBudgetTokens)
    && input.remainingBudgetTokens >= 0
    ? normalizeTokenCount(input.remainingBudgetTokens)
    : undefined;
  const hardModelMaxTokens = isFiniteNumber(input.hardModelMaxTokens)
    && input.hardModelMaxTokens > 0
    ? normalizeTokenCount(input.hardModelMaxTokens)
    : undefined;
  const minimumFloorTokens = Math.min(128, remainingBudgetTokens ?? 128);

  let upperBoundTokens = pressureScaledTokens;
  if (remainingBudgetTokens !== undefined) {
    upperBoundTokens = Math.min(upperBoundTokens, remainingBudgetTokens);
  }
  if (hardModelMaxTokens !== undefined) {
    upperBoundTokens = Math.min(upperBoundTokens, hardModelMaxTokens);
  }

  const maxOutputTokens = Math.max(upperBoundTokens, minimumFloorTokens);
  const remainingBudgetClamped = remainingBudgetTokens !== undefined
    && remainingBudgetTokens < pressureScaledTokens;
  const scaledForBudget = pressureScale !== 1 || remainingBudgetClamped;

  let reason = "task_kind_default";
  if (maxOutputTokens > upperBoundTokens) {
    reason = "minimum_output_floor_applied";
  } else if (remainingBudgetClamped && upperBoundTokens === remainingBudgetTokens) {
    reason = remainingBudgetTokens === 0
      ? "remaining_budget_exhausted"
      : "remaining_budget_clamped";
  } else if (
    hardModelMaxTokens !== undefined
    && hardModelMaxTokens < pressureScaledTokens
    && upperBoundTokens === hardModelMaxTokens
  ) {
    reason = "hard_model_max_clamped";
  } else if (budgetPressure !== "normal") {
    reason = `budget_pressure_${budgetPressure}`;
  }

  return {
    maxOutputTokens,
    scaledForBudget,
    reason,
  };
}
