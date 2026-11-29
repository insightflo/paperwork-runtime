import { describe, expect, it } from "vitest";
import {
  computeAdaptiveMaxOutputTokens,
  DEFAULT_OUTPUT_TOKEN_CAPS,
  type OutputTaskKind,
} from "../services/response-length-cap.js";

describe("DEFAULT_OUTPUT_TOKEN_CAPS", () => {
  it("defines the required output token cap for every task kind", () => {
    expect(DEFAULT_OUTPUT_TOKEN_CAPS).toEqual({
      classify: 256,
      oversight: 512,
      validate: 768,
      summarize: 1024,
      implement: 4096,
      report: 4096,
    });
  });
});

describe("computeAdaptiveMaxOutputTokens", () => {
  it("returns the default cap for every task kind under normal pressure", () => {
    const expectations: Array<[OutputTaskKind, number]> = [
      ["classify", 256],
      ["oversight", 512],
      ["validate", 768],
      ["summarize", 1024],
      ["implement", 4096],
      ["report", 4096],
    ];

    for (const [taskKind, maxOutputTokens] of expectations) {
      expect(computeAdaptiveMaxOutputTokens({ taskKind })).toEqual({
        maxOutputTokens,
        scaledForBudget: false,
        reason: "task_kind_default",
      });
    }
  });

  it("scales output length by 0.75 under elevated budget pressure", () => {
    expect(computeAdaptiveMaxOutputTokens({
      taskKind: "classify",
      budgetPressure: "elevated",
    })).toEqual({
      maxOutputTokens: 192,
      scaledForBudget: true,
      reason: "budget_pressure_elevated",
    });

    expect(computeAdaptiveMaxOutputTokens({
      taskKind: "report",
      budgetPressure: "elevated",
    })).toEqual({
      maxOutputTokens: 3072,
      scaledForBudget: true,
      reason: "budget_pressure_elevated",
    });
  });

  it("scales output length by 0.5 under critical budget pressure", () => {
    expect(computeAdaptiveMaxOutputTokens({
      taskKind: "validate",
      budgetPressure: "critical",
    })).toEqual({
      maxOutputTokens: 384,
      scaledForBudget: true,
      reason: "budget_pressure_critical",
    });
  });

  it("clamps output length to the remaining token budget", () => {
    expect(computeAdaptiveMaxOutputTokens({
      taskKind: "implement",
      remainingBudgetTokens: 500,
    })).toEqual({
      maxOutputTokens: 500,
      scaledForBudget: true,
      reason: "remaining_budget_clamped",
    });
  });

  it("does not synthesize budget above a low remaining token budget", () => {
    expect(computeAdaptiveMaxOutputTokens({
      taskKind: "summarize",
      remainingBudgetTokens: 64,
    })).toEqual({
      maxOutputTokens: 64,
      scaledForBudget: true,
      reason: "remaining_budget_clamped",
    });
  });

  it("clamps output length to the hard model maximum", () => {
    expect(computeAdaptiveMaxOutputTokens({
      taskKind: "summarize",
      hardModelMaxTokens: 512,
    })).toEqual({
      maxOutputTokens: 512,
      scaledForBudget: false,
      reason: "hard_model_max_clamped",
    });
  });

  it("uses the most restrictive applicable clamp after pressure scaling", () => {
    expect(computeAdaptiveMaxOutputTokens({
      taskKind: "implement",
      budgetPressure: "critical",
      remainingBudgetTokens: 1500,
      hardModelMaxTokens: 1000,
    })).toEqual({
      maxOutputTokens: 1000,
      scaledForBudget: true,
      reason: "hard_model_max_clamped",
    });
  });

  it("returns zero when the remaining token budget is exhausted", () => {
    expect(computeAdaptiveMaxOutputTokens({
      taskKind: "report",
      budgetPressure: "critical",
      remainingBudgetTokens: 0,
      hardModelMaxTokens: 1000,
    })).toEqual({
      maxOutputTokens: 0,
      scaledForBudget: true,
      reason: "remaining_budget_exhausted",
    });
  });

  it("ignores invalid optional budget and model maximum values", () => {
    for (const remainingBudgetTokens of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computeAdaptiveMaxOutputTokens({
        taskKind: "oversight",
        remainingBudgetTokens,
      })).toEqual({
        maxOutputTokens: 512,
        scaledForBudget: false,
        reason: "task_kind_default",
      });
    }

    for (const hardModelMaxTokens of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computeAdaptiveMaxOutputTokens({
        taskKind: "oversight",
        hardModelMaxTokens,
      })).toEqual({
        maxOutputTokens: 512,
        scaledForBudget: false,
        reason: "task_kind_default",
      });
    }
  });
});
