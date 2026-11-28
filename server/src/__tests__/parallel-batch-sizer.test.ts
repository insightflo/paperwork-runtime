import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_CONCURRENCY,
  computeTokenAwareBatchSize,
  type BatchSizerInput,
} from "../services/parallel-batch-sizer.js";

function compute(overrides: Partial<BatchSizerInput>) {
  return computeTokenAwareBatchSize({
    totalItems: 0,
    estimatedTokensPerItem: 1,
    remainingTokenBudget: 0,
    ...overrides,
  });
}

describe("computeTokenAwareBatchSize", () => {
  it("returns an empty plan for an empty queue", () => {
    expect(compute({ totalItems: 0, remainingTokenBudget: 1_000 })).toEqual({
      batchSize: 0,
      totalBatches: 0,
      cappedByBudget: false,
      reason: "empty_queue",
    });
  });

  it("uses the full default concurrency when the token budget does not constrain the batch", () => {
    expect(compute({
      totalItems: 10,
      estimatedTokensPerItem: 10,
      remainingTokenBudget: 1_000,
    })).toEqual({
      batchSize: DEFAULT_MAX_CONCURRENCY,
      totalBatches: 3,
      cappedByBudget: false,
      reason: "concurrency_limited",
    });
  });

  it("caps the batch size when the remaining token budget fits fewer items than concurrency", () => {
    expect(compute({
      totalItems: 10,
      estimatedTokensPerItem: 100,
      remainingTokenBudget: 350,
      maxConcurrency: 6,
    })).toEqual({
      batchSize: 3,
      totalBatches: 4,
      cappedByBudget: true,
      reason: "budget_limited",
    });
  });

  it("halts with a zero batch size when the token budget is exhausted", () => {
    expect(compute({
      totalItems: 5,
      estimatedTokensPerItem: 100,
      remainingTokenBudget: 0,
    })).toEqual({
      batchSize: 0,
      totalBatches: 0,
      cappedByBudget: true,
      reason: "budget_exhausted",
    });
  });

  it("treats zero-cost items as unconstrained by the token budget", () => {
    expect(compute({
      totalItems: 9,
      estimatedTokensPerItem: 0,
      remainingTokenBudget: 0,
    })).toEqual({
      batchSize: DEFAULT_MAX_CONCURRENCY,
      totalBatches: 3,
      cappedByBudget: false,
      reason: "concurrency_limited",
    });
  });

  it("limits the batch to the available items when the queue is smaller than concurrency", () => {
    expect(compute({
      totalItems: 2,
      estimatedTokensPerItem: 10,
      remainingTokenBudget: 1_000,
      maxConcurrency: 4,
    })).toEqual({
      batchSize: 2,
      totalBatches: 1,
      cappedByBudget: false,
      reason: "item_limited",
    });
  });

  it("sanitizes negative and NaN inputs before computing the plan", () => {
    expect(compute({
      totalItems: 6,
      estimatedTokensPerItem: -10,
      remainingTokenBudget: Number.NaN,
      maxConcurrency: -2,
    })).toEqual({
      batchSize: 1,
      totalBatches: 6,
      cappedByBudget: false,
      reason: "concurrency_limited",
    });

    expect(compute({
      totalItems: Number.NaN,
      estimatedTokensPerItem: 10,
      remainingTokenBudget: 1_000,
    })).toEqual({
      batchSize: 0,
      totalBatches: 0,
      cappedByBudget: false,
      reason: "empty_queue",
    });
  });

  it("uses the default concurrency and floors fractional item counts", () => {
    expect(compute({
      totalItems: 5.9,
      estimatedTokensPerItem: 10,
      remainingTokenBudget: 1_000,
      maxConcurrency: Number.NaN,
    })).toEqual({
      batchSize: 4,
      totalBatches: 2,
      cappedByBudget: false,
      reason: "concurrency_limited",
    });
  });
});
