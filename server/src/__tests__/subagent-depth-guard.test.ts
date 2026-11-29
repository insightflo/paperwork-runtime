import { describe, expect, it } from "vitest";
import {
  evaluateSubagentSpawn,
  type SubagentGuardPolicy,
  type SubagentSpawnRequest,
} from "../services/subagent-depth-guard.js";

const baseRequest: SubagentSpawnRequest = {
  currentDepth: 1,
  activeChildren: 1,
  totalDescendants: 3,
  estimatedCostUsd: 1,
  remainingBudgetUsd: 5,
};

const basePolicy: SubagentGuardPolicy = {
  maxDepth: 4,
  maxConcurrentChildren: 3,
  maxTotalDescendants: 10,
  minRemainingBudgetUsd: 0.5,
};

describe("evaluateSubagentSpawn", () => {
  it("allows a spawn within depth, fan-out, descendant, and budget limits", () => {
    expect(evaluateSubagentSpawn(baseRequest, basePolicy)).toEqual({
      allowed: true,
      violations: [],
      nextDepth: 2,
      remainingChildrenCapacity: 2,
    });
  });

  it("rejects a spawn when the next depth exceeds the maximum depth", () => {
    const result = evaluateSubagentSpawn(
      { ...baseRequest, currentDepth: 4 },
      basePolicy,
    );

    expect(result).toEqual({
      allowed: false,
      violations: ["max_depth_exceeded"],
      nextDepth: 5,
      remainingChildrenCapacity: 2,
    });
  });

  it("rejects a spawn when active children reach the concurrent children limit", () => {
    const result = evaluateSubagentSpawn(
      { ...baseRequest, activeChildren: 3 },
      basePolicy,
    );

    expect(result).toEqual({
      allowed: false,
      violations: ["max_concurrent_children_exceeded"],
      nextDepth: 2,
      remainingChildrenCapacity: 0,
    });
  });

  it("rejects a spawn when total descendants reach the descendants limit", () => {
    const result = evaluateSubagentSpawn(
      { ...baseRequest, totalDescendants: 10 },
      basePolicy,
    );

    expect(result).toEqual({
      allowed: false,
      violations: ["max_descendants_exceeded"],
      nextDepth: 2,
      remainingChildrenCapacity: 2,
    });
  });

  it("rejects a spawn that would cross the minimum remaining budget floor", () => {
    const result = evaluateSubagentSpawn(
      { ...baseRequest, estimatedCostUsd: 1.5, remainingBudgetUsd: 2 },
      { ...basePolicy, minRemainingBudgetUsd: 0.75 },
    );

    expect(result).toEqual({
      allowed: false,
      violations: ["insufficient_budget"],
      nextDepth: 2,
      remainingChildrenCapacity: 2,
    });
  });

  it("reports multiple simultaneous violations in deterministic order", () => {
    const result = evaluateSubagentSpawn(
      {
        currentDepth: 5,
        activeChildren: 4,
        totalDescendants: 8,
        estimatedCostUsd: 2,
        remainingBudgetUsd: 1,
      },
      {
        maxDepth: 3,
        maxConcurrentChildren: 2,
        maxTotalDescendants: 5,
        minRemainingBudgetUsd: 0,
      },
    );

    expect(result).toEqual({
      allowed: false,
      violations: [
        "max_depth_exceeded",
        "max_concurrent_children_exceeded",
        "max_descendants_exceeded",
        "insufficient_budget",
      ],
      nextDepth: 6,
      remainingChildrenCapacity: 0,
    });
  });

  it("sanitizes fractional, negative, and non-finite integer counts before evaluating", () => {
    const result = evaluateSubagentSpawn(
      {
        ...baseRequest,
        currentDepth: Number.NaN,
        activeChildren: 1.9,
        totalDescendants: -2,
      },
      {
        ...basePolicy,
        maxDepth: 4.9,
        maxConcurrentChildren: 2.9,
        maxTotalDescendants: 1.9,
      },
    );

    expect(result).toEqual({
      allowed: true,
      violations: [],
      nextDepth: 1,
      remainingChildrenCapacity: 1,
    });
  });
});
