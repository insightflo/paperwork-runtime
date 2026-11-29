export interface CostGuardrailInput {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cachedInputDiscountRatio?: number;
  maxSingleCallUsd: number;
}

export interface CostGuardrailResult {
  estimatedUsd: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  allowed: boolean;
  overageUsd: number;
}

/** 캐시 입력을 정가의 10%로 과금하는 프로바이더 요율 가정(할인율 90%). */
export const DEFAULT_CACHED_INPUT_DISCOUNT_RATIO = 0.9;

function sanitizeNonNegativeFinite(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

export function evaluateCallCostGuardrail(input: CostGuardrailInput): CostGuardrailResult {
  const inputTokens = sanitizeNonNegativeFinite(input.inputTokens);
  const outputTokens = sanitizeNonNegativeFinite(input.outputTokens);
  const cachedInputTokens = sanitizeNonNegativeFinite(input.cachedInputTokens);
  const inputRate = sanitizeNonNegativeFinite(input.inputUsdPerMillion);
  const outputRate = sanitizeNonNegativeFinite(input.outputUsdPerMillion);
  const maxSingleCallUsd = sanitizeNonNegativeFinite(input.maxSingleCallUsd);
  const discountInput = sanitizeNonNegativeFinite(input.cachedInputDiscountRatio ?? DEFAULT_CACHED_INPUT_DISCOUNT_RATIO);
  const discount = Math.min(1, Math.max(0, discountInput));

  const cached = Math.min(inputTokens, cachedInputTokens);
  const uncached = Math.max(0, inputTokens - cached);
  const rawUsd = (uncached / 1_000_000) * inputRate
    + (cached / 1_000_000) * inputRate * (1 - discount)
    + (outputTokens / 1_000_000) * outputRate;
  const estimatedUsd = Math.round(rawUsd * 1_000_000) / 1_000_000;
  const allowed = estimatedUsd <= maxSingleCallUsd;
  const overageUsd = allowed ? 0 : Math.round((estimatedUsd - maxSingleCallUsd) * 1_000_000) / 1_000_000;

  return {
    estimatedUsd,
    uncachedInputTokens: uncached,
    cachedInputTokens: cached,
    allowed,
    overageUsd,
  };
}
