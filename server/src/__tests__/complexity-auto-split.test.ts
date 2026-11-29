import { describe, expect, it } from "vitest";
import {
  applyComplexityAutoSplitExpansion,
  evaluateComplexityAutoSplit,
  COMPLEXITY_AUTO_SPLIT_MAX_PARALLELISM,
} from "../services/missions/complexity-auto-split.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

function parentStep(overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id: "action-parent",
    name: "[ACTION] Author launch package",
    type: "action",
    agentId: "agent-1",
    dependencies: ["upstream-research"],
    graphWorkProductRequired: true,
    description: "Base parent instructions.",
    ...overrides,
  };
}

const fourSlices = [
  { key: "positioning", title: "Positioning" },
  { key: "deck", title: "Deck" },
  { key: "docs", title: "Docs" },
  { key: "release", title: "Release notes" },
];

describe("evaluateComplexityAutoSplit", () => {
  it("does not split a small normal unit even when two structured candidates exist", () => {
    const decision = evaluateComplexityAutoSplit({
      id: "unit-small",
      splitCandidates: fourSlices.slice(0, 2),
    }, { enabled: true });

    expect(decision.shouldSplit).toBe(false);
    expect(decision.reason).toBe("below_complexity_threshold");
    expect(decision.slices).toEqual([]);
  });

  it("splits a large structured multi-slice unit with bounded parallelism", () => {
    const decision = evaluateComplexityAutoSplit({
      id: "unit-large",
      subtasks: fourSlices,
    }, { enabled: true });

    expect(decision.shouldSplit).toBe(true);
    expect(decision.reason).toBe("structured_unit_count");
    expect(decision.slices).toHaveLength(4);
    expect(decision.maxParallelism).toBe(COMPLEXITY_AUTO_SPLIT_MAX_PARALLELISM);
  });

  it("splits a unit with structured prior turn-budget or no-progress failure history", () => {
    const decision = evaluateComplexityAutoSplit({
      id: "unit-retry",
      autoSplitEligible: true,
      failureHistory: [{ kind: "turn_budget_exhausted", count: 1 }],
      splitCandidates: fourSlices.slice(0, 2),
    }, { enabled: true });

    expect(decision.shouldSplit).toBe(true);
    expect(decision.reason).toBe("explicit_auto_split_eligible");
    expect(decision.maxParallelism).toBe(2);
  });

  it("fails closed at depth 1 so already-split slices are never split again", () => {
    const decision = evaluateComplexityAutoSplit({
      id: "slice-child",
      autoSplitEligible: true,
      autoSplitDepth: 1,
      parentSplitKey: "positioning",
      splitCandidates: fourSlices,
    }, { enabled: true });

    expect(decision.shouldSplit).toBe(false);
    expect(decision.reason).toBe("depth_cap");
  });

  it("cleanly bypasses split when PAPERWORK_COMPLEXITY_AUTO_SPLIT is disabled", () => {
    const decision = evaluateComplexityAutoSplit({
      id: "unit-large",
      autoSplitEligible: true,
      splitCandidates: fourSlices,
    }, { enabled: false });

    expect(decision.shouldSplit).toBe(false);
    expect(decision.reason).toBe("disabled_by_env");
  });
});

describe("applyComplexityAutoSplitExpansion", () => {
  it("creates deterministic bounded child slices and keeps the parent as the aggregation barrier", () => {
    const unit = {
      id: "unit-large",
      autoSplitEligible: true,
      splitCandidates: fourSlices,
    };
    const input = { units: [unit], steps: [parentStep()], env: {} as NodeJS.ProcessEnv };

    const first = applyComplexityAutoSplitExpansion(input);
    const second = applyComplexityAutoSplitExpansion(input);

    expect(first.steps.map((step) => step.id)).toEqual(second.steps.map((step) => step.id));
    expect(first.steps).toHaveLength(5);
    const slices = first.steps.filter((step) => step.id !== "action-parent");
    const parent = first.steps.find((step) => step.id === "action-parent");
    expect(parent).toBeDefined();
    expect(parent?.dependencies).toEqual(slices.map((step) => step.id));
    expect(parent?.description).toContain('"role":"synthesis"');
    expect(parent?.description).toContain('"sliceStepIds"');
    expect((parent as unknown as Record<string, unknown>).autoSplitNode).toMatchObject({
      role: "synthesis",
      sliceStepIds: slices.map((step) => step.id),
      maxParallelism: 3,
    });

    const firstWave = slices.slice(0, 3);
    const secondWave = slices.slice(3);
    for (const slice of firstWave) {
      expect(slice.dependencies).toEqual(["upstream-research"]);
      expect(slice.description).toContain('"role":"slice"');
      expect(slice.description).toContain('"depth":1');
    }
    expect(secondWave).toHaveLength(1);
    expect(secondWave[0]?.dependencies).toEqual([
      "upstream-research",
      ...firstWave.map((step) => step.id),
    ]);

    const recursive = applyComplexityAutoSplitExpansion({
      units: first.steps as unknown as Record<string, unknown>[],
      steps: first.steps,
      env: {} as NodeJS.ProcessEnv,
    });
    expect(recursive.steps.map((step) => step.id)).toEqual(first.steps.map((step) => step.id));
    expect(recursive.decisions).toEqual([]);
  });

  it("keeps revision source provenance on the synthesis parent only", () => {
    const step = parentStep({ sourceStepId: "source-parent-step" } as Partial<WorkflowStep>);
    const result = applyComplexityAutoSplitExpansion({
      units: [{ id: "unit-large", autoSplitEligible: true, splitCandidates: fourSlices.slice(0, 2) }],
      steps: [step],
      env: {} as NodeJS.ProcessEnv,
    });

    const parent = result.steps.find((candidate) => candidate.id === step.id);
    const slices = result.steps.filter((candidate) => candidate.id !== step.id);
    expect((parent as unknown as Record<string, unknown>).sourceStepId).toBe("source-parent-step");
    for (const slice of slices) {
      expect((slice as unknown as Record<string, unknown>).sourceStepId).toBeUndefined();
    }
  });

  it("does not modify the step list when the environment gate is off", () => {
    const result = applyComplexityAutoSplitExpansion({
      units: [{ id: "unit-large", autoSplitEligible: true, splitCandidates: fourSlices }],
      steps: [parentStep()],
      env: { PAPERWORK_COMPLEXITY_AUTO_SPLIT: "0" } as NodeJS.ProcessEnv,
    });

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]?.id).toBe("action-parent");
    expect(result.steps[0]?.dependencies).toEqual(["upstream-research"]);
    expect(result.decisions).toEqual([]);

    const falseResult = applyComplexityAutoSplitExpansion({
      units: [{ id: "unit-large", autoSplitEligible: true, splitCandidates: fourSlices }],
      steps: [parentStep()],
      env: { PAPERWORK_COMPLEXITY_AUTO_SPLIT: "false" } as NodeJS.ProcessEnv,
    });
    expect(falseResult.steps).toHaveLength(1);
  });
});
