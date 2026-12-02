import { describe, expect, it } from "vitest";
import { applyComplexityAutoSplitExpansion, evaluateComplexityAutoSplit } from "../services/missions/complexity-auto-split.js";
import { assertRevisionReuseUnchanged } from "../services/missions/revision-reuse-materialization.js";
import { stableStringify } from "../services/issue-execution-cards/hash.js";
import { missionOwnerPlanDecisionSubmitSchema } from "@paperclipai/shared/validators/workflow-agent-api";
import { buildMissionOwnerPlanRevisionDraft } from "../services/mission-owner-plan-decisions.js";
import { buildPaqoWorkflowSteps } from "../services/missions/paqo-workflow-steps.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

type PlanDecisionUnit = Record<string, unknown>;

function submissionDecision(unit: PlanDecisionUnit): Record<string, unknown> {
  return {
    missionId: "mission-1",
    missionGoal: "Deliver the launch package",
    selectedExecutionUnits: [unit],
    requiredInputs: [],
    successCriteria: [],
    steps: [],
  };
}

function materializeSubmission(decision: Record<string, unknown>): WorkflowStep[] {
  const draftResult = buildMissionOwnerPlanRevisionDraft({
    decision,
    expectedMissionId: "mission-1",
    planningIssueId: "planning-1",
    commentId: null,
  });
  if (!draftResult.ok) throw new Error(draftResult.diagnostics.map((diagnostic) => diagnostic.message).join("; "));
  return buildPaqoWorkflowSteps(draftResult.draft, {
    id: "mission-1",
    title: "Launch package",
    ownerAgentId: "agent-owner",
  });
}

function complexUnit(splitCandidates: PlanDecisionUnit[]): PlanDecisionUnit {
  return {
    id: "unit-large",
    type: "action",
    title: "Author launch package",
    assigneeAgentId: "agent-1",
    graphWorkProductRequired: true,
    autoSplitEligible: true,
    estimatedFileCount: 12,
    splitCandidates,
  };
}

function legacyUnit(): PlanDecisionUnit {
  return {
    id: "unit-legacy",
    type: "action",
    kind: "mission_plan_unit",
    title: "Write one README",
    assigneeAgentId: "agent-1",
    reason: "One small documentation deliverable.",
    expectedOutput: "README update",
    acceptanceCriteria: ["README documents the workflow"],
    evidenceRequired: ["README diff"],
    sourceRef: { type: "mission_plan_unit", id: "unit-legacy" },
    dependsOn: [],
    toolNames: [],
    toolArgs: {},
    knowledgeBaseIds: [],
    skillRefs: [],
    graphWorkProductRequired: true,
  };
}

const threeCandidates = [
  { key: "positioning", title: "Positioning", deliverable: "positioning.md", estimatedFileCount: 3 },
  { key: "deck", title: "Deck", deliverable: "deck.md", estimatedFileCount: 5 },
  { key: "docs", title: "Docs", deliverable: "docs.md", estimatedFileCount: 4 },
];

function nodeOf(step: WorkflowStep): Record<string, unknown> | undefined {
  return Reflect.get(step, "autoSplitNode") as Record<string, unknown> | undefined;
}

function diagnosticOf(step: WorkflowStep): Record<string, unknown> {
  return Reflect.get(step, "autoSplitEvaluation") as Record<string, unknown>;
}

function finalQaOf(steps: WorkflowStep[]): WorkflowStep {
  const qaStep = steps.find((step) => step.name === "[QA] Verify mission result");
  if (!qaStep) throw new Error("final QA step missing");
  return qaStep;
}

describe("complexity auto-split durable diagnostics", () => {
  it("expands structured complex units into bounded parallel waves and stamps the positive decision", () => {
    const steps = materializeSubmission(submissionDecision(complexUnit(threeCandidates)));
    const ids = steps.map((step) => step.id);
    const slices = steps.filter((step) => nodeOf(step)?.role === "slice");
    const synthesis = steps.filter((step) => nodeOf(step)?.role === "synthesis");

    expect(ids.some((id) => id.includes("-slice-"))).toBe(true);
    expect(slices).toHaveLength(3);
    expect(slices.every((slice) => slice.dependencies.filter((dependency) => dependency.includes("-slice-")).length === 0)).toBe(true);
    expect(synthesis).toHaveLength(1);
    expect(synthesis[0]?.dependencies).toEqual(slices.map((step) => step.id));

    const diagnostic = diagnosticOf(synthesis[0]!);
    expect(diagnostic).toMatchObject({
      version: 1,
      shouldSplit: true,
      reason: "explicit_auto_split_eligible",
      sliceCount: 3,
      measured: { estimatedFileCount: 12, structuredUnitCount: 3, candidateSliceCount: 3 },
      policy: { fileThreshold: 8, subtaskThreshold: 4, maxSlices: 6 },
    });
    expect(diagnostic.maxParallelism).toBeLessThanOrEqual(3);
  });

  it("caps the second wave by making slice four depend on the first three slices", () => {
    const fiveCandidates = [
      ...threeCandidates,
      { key: "release", title: "Release", deliverable: "release.md", estimatedFileCount: 2 },
      { key: "qa-notes", title: "QA notes", deliverable: "qa-notes.md", estimatedFileCount: 2 },
    ];
    const steps = materializeSubmission(submissionDecision(complexUnit(fiveCandidates)));
    const slices = steps.filter((step) => nodeOf(step)?.role === "slice");
    const sliceIds = slices.map((step) => step.id);

    expect(slices).toHaveLength(5);
    expect(slices[3]?.dependencies).toEqual(sliceIds.slice(0, 3));
    expect(slices[4]?.dependencies).toEqual(sliceIds.slice(0, 3));
  });

  it("keeps legacy units materially unchanged and stamps a durable negative decision", () => {
    const steps = materializeSubmission(submissionDecision(legacyUnit()));

    expect(steps.filter((step) => step.id.includes("-slice-"))).toHaveLength(0);
    expect(steps.map((step) => [step.id, step.dependencies])).toEqual([
      ["action-1-782ef25203", []],
      ["qa-741083cbad", ["action-1-782ef25203"]],
    ]);
    expect(diagnosticOf(steps[0]!)).toMatchObject({
      shouldSplit: false,
      reason: "insufficient_structured_slices",
      sliceCount: 0,
      maxParallelism: 1,
      measured: { estimatedFileCount: 0, structuredUnitCount: 0, candidateSliceCount: 0 },
    });
  });

  it("passes revision-reuse copied A steps through byte-identically without stamping autoSplitEvaluation", () => {
    // P1-6: A 는 원문 스냅샷이므로 auto-split 진단이 덧씌워지면 재사용 물화 검증이 드리프트로 거부된다.
    const copiedStep: WorkflowStep = {
      id: "action-1-copied-a",
      name: "[ACTION] Author launch package",
      type: "action",
      agentId: "agent-1",
      dependencies: [],
      graphWorkProductRequired: true,
      description: "Historical A instructions copied verbatim.",
    };
    const copiedSteps = new Map([[copiedStep.id, structuredClone(copiedStep)]]);

    const result = applyComplexityAutoSplitExpansion({
      units: [{ ...complexUnit(threeCandidates), id: copiedStep.id }],
      steps: [copiedStep],
      copiedStepIds: new Set([copiedStep.id]),
      env: {} as NodeJS.ProcessEnv,
    });

    expect(result.steps).toHaveLength(1);
    expect(diagnosticOf(result.steps[0]!)).toBeUndefined();
    expect(stableStringify(result.steps[0])).toBe(stableStringify(copiedSteps.get(copiedStep.id)));
    expect(() => assertRevisionReuseUnchanged(copiedSteps, result.steps)).not.toThrow();
  });

  it("carries positive decisions into mission QA audit text without inventing one for legacy units", () => {
    const splitQa = finalQaOf(materializeSubmission(submissionDecision(complexUnit(threeCandidates))));
    const prefix = "paperworkAutoSplitDecisions=";
    const auditLines = splitQa.description?.split("\n").filter((line) => line.startsWith(prefix)) ?? [];

    expect(auditLines).toHaveLength(1);
    const parsed = JSON.parse(auditLines[0]!.slice(prefix.length)) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      shouldSplit: true,
      reason: "explicit_auto_split_eligible",
      sliceCount: 3,
      maxParallelism: 3,
    });

    const legacyQa = finalQaOf(materializeSubmission(submissionDecision(legacyUnit())));
    expect(legacyQa.description?.split("\n").filter((line) => line.startsWith(prefix))).toEqual([]);
  });

  it("keeps the additive planner schema and rejection path unchanged", () => {
    expect(missionOwnerPlanDecisionSubmitSchema.safeParse({ decision: submissionDecision(legacyUnit()) }).success).toBe(true);

    const invalid = submissionDecision(complexUnit([threeCandidates[0]!]));
    const parsed = missionOwnerPlanDecisionSubmitSchema.safeParse({ decision: invalid });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.path.join(".") === "decision.selectedExecutionUnits.0.splitCandidates")).toBe(true);
    }
  });

  it("keeps the 4/8 complexity thresholds unchanged", () => {
    const decision = evaluateComplexityAutoSplit({
      id: "unit-small",
      splitCandidates: threeCandidates.slice(0, 2),
    }, { enabled: true });

    expect(decision.reason).toBe("below_complexity_threshold");
  });
});
