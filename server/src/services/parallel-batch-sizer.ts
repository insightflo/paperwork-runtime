export const DEFAULT_MAX_CONCURRENCY = 4;

export interface BatchSizerInput {
  totalItems: number;
  estimatedTokensPerItem: number;
  remainingTokenBudget: number;
  maxConcurrency?: number;
}

export interface BatchSizerPlan {
  batchSize: number;
  totalBatches: number;
  cappedByBudget: boolean;
  reason: string;
}

function sanitizeNonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function sanitizeNonNegativeNumber(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.max(0, value);
}

function sanitizeMaxConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_CONCURRENCY;
  return Math.max(1, Math.floor(value));
}

function batchSizerReason(input: {
  batchSize: number;
  totalItems: number;
  maxConcurrency: number;
  cappedByBudget: boolean;
}): string {
  if (input.cappedByBudget) {
    return input.batchSize === 0 ? "budget_exhausted" : "budget_limited";
  }
  return input.totalItems <= input.maxConcurrency ? "item_limited" : "concurrency_limited";
}

export function computeTokenAwareBatchSize(input: BatchSizerInput): BatchSizerPlan {
  const totalItems = sanitizeNonNegativeInteger(input.totalItems);
  const estimatedTokensPerItem = sanitizeNonNegativeNumber(input.estimatedTokensPerItem);
  const remainingTokenBudget = sanitizeNonNegativeNumber(input.remainingTokenBudget);
  const maxConcurrency = sanitizeMaxConcurrency(input.maxConcurrency);

  if (totalItems === 0) {
    return {
      batchSize: 0,
      totalBatches: 0,
      cappedByBudget: false,
      reason: "empty_queue",
    };
  }

  const budgetFit = estimatedTokensPerItem > 0
    ? Math.floor(remainingTokenBudget / estimatedTokensPerItem)
    : maxConcurrency;
  const batchSize = Math.max(0, Math.min(totalItems, maxConcurrency, budgetFit));
  const totalBatches = batchSize > 0 ? Math.ceil(totalItems / batchSize) : 0;
  const cappedByBudget = budgetFit < Math.min(totalItems, maxConcurrency);

  return {
    batchSize,
    totalBatches,
    cappedByBudget,
    reason: batchSizerReason({
      batchSize,
      totalItems,
      maxConcurrency,
      cappedByBudget,
    }),
  };
}
