import { describe, expect, it } from "vitest";
import { projectBudgetBurn } from "../services/budget-burn-projector.js";

describe("projectBudgetBurn", () => {
  it("returns a null exhaustion estimate when no time has elapsed", () => {
    expect(projectBudgetBurn({
      spentUsd: 25,
      budgetCapUsd: 100,
      elapsedHours: 0,
      periodTotalHours: 168,
    })).toEqual({
      burnRateUsdPerHour: 0,
      projectedPeriodSpendUsd: 25,
      remainingBudgetUsd: 75,
      estimatedHoursToExhaustion: null,
      status: "on_track",
    });
  });

  it("classifies a low projected spend as on_track", () => {
    expect(projectBudgetBurn({
      spentUsd: 20,
      budgetCapUsd: 100,
      elapsedHours: 10,
      periodTotalHours: 20,
    })).toEqual({
      burnRateUsdPerHour: 2,
      projectedPeriodSpendUsd: 40,
      remainingBudgetUsd: 80,
      estimatedHoursToExhaustion: 40,
      status: "on_track",
    });
  });

  it("classifies projected spend at exactly 85 percent of cap as elevated", () => {
    expect(projectBudgetBurn({
      spentUsd: 17,
      budgetCapUsd: 100,
      elapsedHours: 10,
      periodTotalHours: 50,
    })).toEqual({
      burnRateUsdPerHour: 1.7,
      projectedPeriodSpendUsd: 85,
      remainingBudgetUsd: 83,
      estimatedHoursToExhaustion: 48.82,
      status: "elevated",
    });
  });

  it("classifies projected spend above cap as projected_overrun", () => {
    expect(projectBudgetBurn({
      spentUsd: 60,
      budgetCapUsd: 100,
      elapsedHours: 10,
      periodTotalHours: 100,
    })).toEqual({
      burnRateUsdPerHour: 6,
      projectedPeriodSpendUsd: 600,
      remainingBudgetUsd: 40,
      estimatedHoursToExhaustion: 6.67,
      status: "projected_overrun",
    });
  });

  it("classifies spend equal to cap as exhausted with zero hours remaining", () => {
    expect(projectBudgetBurn({
      spentUsd: 100,
      budgetCapUsd: 100,
      elapsedHours: 10,
      periodTotalHours: 100,
    })).toEqual({
      burnRateUsdPerHour: 10,
      projectedPeriodSpendUsd: 1000,
      remainingBudgetUsd: 0,
      estimatedHoursToExhaustion: 0,
      status: "exhausted",
    });
  });

  it("classifies a zero budget cap as exhausted even when nothing is spent", () => {
    expect(projectBudgetBurn({
      spentUsd: 0,
      budgetCapUsd: 0,
      elapsedHours: 5,
      periodTotalHours: 100,
    })).toEqual({
      burnRateUsdPerHour: 0,
      projectedPeriodSpendUsd: 0,
      remainingBudgetUsd: 0,
      estimatedHoursToExhaustion: null,
      status: "exhausted",
    });
  });

  it("sanitizes negative and NaN inputs to zero", () => {
    expect(projectBudgetBurn({
      spentUsd: -12.5,
      budgetCapUsd: Number.NaN,
      elapsedHours: -2,
      periodTotalHours: Number.NaN,
    })).toEqual({
      burnRateUsdPerHour: 0,
      projectedPeriodSpendUsd: 0,
      remainingBudgetUsd: 0,
      estimatedHoursToExhaustion: null,
      status: "exhausted",
    });
  });

  it("sanitizes non-finite inputs to zero", () => {
    expect(projectBudgetBurn({
      spentUsd: Number.POSITIVE_INFINITY,
      budgetCapUsd: 100,
      elapsedHours: Number.POSITIVE_INFINITY,
      periodTotalHours: 100,
    })).toEqual({
      burnRateUsdPerHour: 0,
      projectedPeriodSpendUsd: 0,
      remainingBudgetUsd: 100,
      estimatedHoursToExhaustion: null,
      status: "on_track",
    });
  });

  it("rounds burn rate to four decimals and exhaustion hours to two decimals", () => {
    expect(projectBudgetBurn({
      spentUsd: 1,
      budgetCapUsd: 10,
      elapsedHours: 3,
      periodTotalHours: 9,
    })).toEqual({
      burnRateUsdPerHour: 0.3333,
      projectedPeriodSpendUsd: 3,
      remainingBudgetUsd: 9,
      estimatedHoursToExhaustion: 27,
      status: "on_track",
    });
  });
});
