export interface PromptCostTier {
  model: string;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  maxContextTokens: number;
}

export interface PromptCostCheckResult {
  model: string;
  fitsContext: boolean;
  fitsBudget: boolean;
  estimatedCostUsd: number;
  maxAffordableOutputTokens: number;
}

function sanitizeNonNegativeFinite(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

export function evaluatePromptCostAcrossTiers(
  inputTokens: number,
  desiredOutputTokens: number,
  maxBudgetUsd: number,
  tiers: readonly PromptCostTier[],
): PromptCostCheckResult[] {
  const sanitizedInputTokens = sanitizeNonNegativeFinite(inputTokens);
  const sanitizedDesiredOutputTokens = sanitizeNonNegativeFinite(desiredOutputTokens);
  const sanitizedMaxBudgetUsd = sanitizeNonNegativeFinite(maxBudgetUsd);

  return tiers.map((tier) => {
    const inputUsdPerMillion = sanitizeNonNegativeFinite(tier.inputUsdPerMillion);
    const outputUsdPerMillion = sanitizeNonNegativeFinite(tier.outputUsdPerMillion);
    const maxContextTokens = sanitizeNonNegativeFinite(tier.maxContextTokens);

    const fitsContext = sanitizedInputTokens + sanitizedDesiredOutputTokens <= maxContextTokens;
    const inputCost = (sanitizedInputTokens / 1_000_000) * inputUsdPerMillion;
    const outputCost = (sanitizedDesiredOutputTokens / 1_000_000) * outputUsdPerMillion;
    const estimatedCostUsd = Math.round((inputCost + outputCost) * 1_000_000) / 1_000_000;
    const fitsBudget = estimatedCostUsd <= sanitizedMaxBudgetUsd;
    const remainingUsd = Math.max(0, sanitizedMaxBudgetUsd - inputCost);
    const contextOutputCapacity = Math.max(0, maxContextTokens - sanitizedInputTokens);
    const uncappedMaxAffordableOutputTokens = outputUsdPerMillion > 0
      ? Math.floor((remainingUsd / outputUsdPerMillion) * 1_000_000)
      : contextOutputCapacity;
    const maxAffordableOutputTokens = Math.min(
      uncappedMaxAffordableOutputTokens,
      contextOutputCapacity,
    );

    return {
      model: tier.model,
      fitsContext,
      fitsBudget,
      estimatedCostUsd,
      maxAffordableOutputTokens,
    };
  });
}
