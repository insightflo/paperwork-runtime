import { describe, expect, it } from "vitest";
import { selectModelTier } from "../services/model-tier-selector.js";

describe("model tier selector", () => {
  it("maps low complexity and low risk to the economy tier", () => {
    const result = selectModelTier({
      complexity: "low",
      risk: "low",
      remainingBudgetRatio: 1,
    });

    expect(result).toMatchObject({
      tier: "economy",
      downgradedByBudget: false,
      escalatedByFailures: false,
    });
    expect(result.reason).toBe("base=economy");
  });

  it.each([
    { complexity: "medium" as const, risk: "low" as const },
    { complexity: "low" as const, risk: "medium" as const },
  ])("maps medium complexity or risk to the standard tier", (input) => {
    const result = selectModelTier({
      ...input,
      remainingBudgetRatio: 1,
    });

    expect(result.tier).toBe("standard");
    expect(result.downgradedByBudget).toBe(false);
  });

  it.each([
    { complexity: "high" as const, risk: "low" as const },
    { complexity: "low" as const, risk: "high" as const },
  ])("maps high complexity or risk to the frontier tier", (input) => {
    const result = selectModelTier({
      ...input,
      remainingBudgetRatio: 1,
    });

    expect(result.tier).toBe("frontier");
    expect(result.downgradedByBudget).toBe(false);
  });

  it("promotes economy work one step after two consecutive failures", () => {
    const result = selectModelTier({
      complexity: "low",
      risk: "low",
      remainingBudgetRatio: 1,
      consecutiveFailures: 2,
    });

    expect(result).toMatchObject({
      tier: "standard",
      escalatedByFailures: true,
      downgradedByBudget: false,
    });
    expect(result.reason).toContain("failure-escalation=standard");
  });

  it("promotes standard work to frontier after repeated failures", () => {
    const result = selectModelTier({
      complexity: "medium",
      risk: "low",
      remainingBudgetRatio: 1,
      consecutiveFailures: 3,
    });

    expect(result).toMatchObject({
      tier: "frontier",
      escalatedByFailures: true,
    });
  });

  it("does not escalate before the consecutive failure threshold", () => {
    const result = selectModelTier({
      complexity: "low",
      risk: "low",
      remainingBudgetRatio: 1,
      consecutiveFailures: 1,
    });

    expect(result).toMatchObject({
      tier: "economy",
      escalatedByFailures: false,
    });
  });

  it("caps standard work at economy when the budget ratio is critically low", () => {
    const result = selectModelTier({
      complexity: "medium",
      risk: "low",
      remainingBudgetRatio: 0.1,
    });

    expect(result).toMatchObject({
      tier: "economy",
      downgradedByBudget: true,
    });
    expect(result.reason).toContain("budget-cap=economy");
  });

  it("caps frontier work at standard when the budget ratio is moderately low", () => {
    const result = selectModelTier({
      complexity: "high",
      risk: "medium",
      remainingBudgetRatio: 0.2,
    });

    expect(result).toMatchObject({
      tier: "standard",
      downgradedByBudget: true,
    });
    expect(result.reason).toContain("budget-cap=standard");
  });

  it("caps frontier work at economy when the budget ratio is critically low", () => {
    const result = selectModelTier({
      complexity: "high",
      risk: "medium",
      remainingBudgetRatio: 0.05,
    });

    expect(result).toMatchObject({
      tier: "economy",
      downgradedByBudget: true,
    });
  });

  it("protects high-risk work from budget downgrades", () => {
    const result = selectModelTier({
      complexity: "low",
      risk: "high",
      remainingBudgetRatio: 0.01,
    });

    expect(result).toMatchObject({
      tier: "frontier",
      downgradedByBudget: false,
    });
    expect(result.reason).not.toContain("budget-cap");
  });

  it("restores the pre-budget tier when forceMinimumTier matches it", () => {
    const result = selectModelTier({
      complexity: "medium",
      risk: "low",
      remainingBudgetRatio: 0.1,
      forceMinimumTier: "standard",
    });

    expect(result).toMatchObject({
      tier: "standard",
      downgradedByBudget: false,
    });
    expect(result.reason).toContain("minimum-floor=standard");
  });

  it("applies forceMinimumTier above the pre-budget tier", () => {
    const result = selectModelTier({
      complexity: "low",
      risk: "low",
      remainingBudgetRatio: 1,
      forceMinimumTier: "frontier",
    });

    expect(result).toMatchObject({
      tier: "frontier",
      downgradedByBudget: false,
      escalatedByFailures: false,
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -0.5])(
    "sanitizes invalid or low out-of-range budget ratio %s as critical pressure",
    (remainingBudgetRatio) => {
      const result = selectModelTier({
        complexity: "medium",
        risk: "low",
        remainingBudgetRatio,
      });

      expect(result).toMatchObject({
        tier: "economy",
        downgradedByBudget: true,
      });
    },
  );

  it("treats budget ratios above one as full budget", () => {
    const result = selectModelTier({
      complexity: "high",
      risk: "medium",
      remainingBudgetRatio: 2,
    });

    expect(result).toMatchObject({
      tier: "frontier",
      downgradedByBudget: false,
    });
  });

  it("returns deterministic reasons for identical requests", () => {
    const input = {
      complexity: "medium" as const,
      risk: "low" as const,
      remainingBudgetRatio: 0.1,
      consecutiveFailures: 2,
      forceMinimumTier: "standard" as const,
    };

    expect(selectModelTier(input).reason).toBe(selectModelTier(input).reason);
  });
});
