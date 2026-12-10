import { describe, expect, it } from "vitest";
import {
  buildWorkflowRunProgress,
  isRunStatusEligibleForSkippedProgress,
  type MissionWorkflowRunStep,
} from "../services/missions/workflow-progress.js";
import {
  buildWorkflowRunHarnessSummary,
  type HarnessSummaryStepRun,
} from "../services/workflow/harness-summary.js";

const NOW = new Date("2026-01-01T12:00:00.000Z");

function missionStep(
  stepId: string,
  status: MissionWorkflowRunStep["status"],
  stepRunId: string | null = `${stepId}-run`,
): MissionWorkflowRunStep {
  return {
    stepId,
    name: stepId,
    type: "agent",
    agentId: "agent-1",
    dependencies: [],
    conditionalDependencies: [],
    description: null,
    toolNames: [],
    knowledgeBaseIds: [],
    status,
    issueId: null,
    issue: null,
    workProducts: [],
    startedAt: null,
    completedAt: null,
    stepRunId,
  };
}

function rowsFor(
  steps: MissionWorkflowRunStep[],
  metadataByStepId: Record<string, unknown> = {},
): Array<{ id?: string | null; stepId: string; metadata?: unknown }> {
  return steps.map((step) => ({
    id: step.stepRunId,
    stepId: step.stepId,
    metadata: metadataByStepId[step.stepId] ?? null,
  }));
}

function completedSteps(count: number): MissionWorkflowRunStep[] {
  return Array.from({ length: count }, (_, index) => missionStep(`completed-${index + 1}`, "completed"));
}

function harnessStep(stepId: string, status: HarnessSummaryStepRun["status"], metadata?: Record<string, unknown>): HarnessSummaryStepRun {
  return {
    id: `${stepId}-run`,
    status,
    startedAt: null,
    completedAt: null,
    retryCount: 0,
    lastDispatchErrorAt: null,
    lastDispatchAcceptedAt: null,
    lastDispatchAttemptAt: null,
    ...(metadata ? { metadata } : {}),
  };
}

describe("buildWorkflowRunProgress skipped-step resolution", () => {
  it("counts the volcengine/openviking conditional skip as resolved", () => {
    const skipped = missionStep("validate-service-report-content", "skipped");
    const steps = [...completedSteps(8), skipped];
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "completed",
      stepRuns: rowsFor(steps, { "validate-service-report-content": { controlFlowSkipped: true } }),
    });
    expect(progress).toMatchObject({
      totalSteps: 9,
      completedSteps: 8,
      skippedSteps: 1,
      resolvedSteps: 9,
      progressPct: 100,
    });
  });

  it("counts a mid-run conditional skip while running and pending steps remain unresolved", () => {
    const steps = [
      ...completedSteps(4),
      missionStep("conditional-skip", "skipped"),
      missionStep("active", "running"),
      missionStep("pending-1", "pending"),
      missionStep("pending-2", "pending"),
      missionStep("pending-3", "pending"),
    ];
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "running",
      stepRuns: rowsFor(steps, { "conditional-skip": { controlFlowSkipped: true } }),
    });
    expect(progress).toMatchObject({ resolvedSteps: 5, progressPct: 56 });
  });

  it("excludes failure-cascade skips from resolution", () => {
    const cascadeSkips = Array.from({ length: 7 }, (_, index) => missionStep(`cascade-${index + 1}`, "skipped"));
    const steps = [missionStep("done", "completed"), missionStep("failed", "failed"), ...cascadeSkips];
    const metadata = Object.fromEntries(cascadeSkips.map((step) => [step.stepId, { failureCascadeSkipped: true }]));
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "failed",
      stepRuns: rowsFor(steps, metadata),
    });
    expect(progress).toMatchObject({ resolvedSteps: 1, progressPct: 11 });
  });

  it("excludes deadlock-reconciler control-flow skips whenever any step failed", () => {
    const steps = [
      missionStep("done", "completed"),
      missionStep("failed", "failed"),
      missionStep("deadlock-skip", "skipped"),
    ];
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "completed",
      stepRuns: rowsFor(steps, {
        "deadlock-skip": { controlFlowSkipped: true, reasonCode: "workflow_deadlock_reconciler" },
      }),
    });
    expect(progress).toMatchObject({ resolvedSteps: 1, progressPct: 33 });
  });

  it("excludes skipped steps for a cancelled run", () => {
    const steps = [
      ...completedSteps(2),
      missionStep("skip-1", "skipped"),
      missionStep("skip-2", "skipped"),
      missionStep("skip-3", "skipped"),
    ];
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "cancelled",
      stepRuns: rowsFor(steps),
    });
    expect(progress).toMatchObject({ resolvedSteps: 2, progressPct: 40 });
  });

  it("excludes a failure-cascade skip even when no step failed", () => {
    const steps = [missionStep("cascade-only", "skipped")];
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "completed",
      stepRuns: rowsFor(steps, { "cascade-only": { failureCascadeSkipped: true } }),
    });
    expect(progress).toMatchObject({ completedSteps: 0, skippedSteps: 1, resolvedSteps: 0, progressPct: 0 });
  });

  it("returns zero resolution and percentage for an empty run", () => {
    expect(buildWorkflowRunProgress([], { runStatus: "completed" })).toEqual({
      totalSteps: 0,
      pendingSteps: 0,
      runningSteps: 0,
      completedSteps: 0,
      failedSteps: 0,
      skippedSteps: 0,
      resolvedSteps: 0,
      progressPct: 0,
    });
  });

  it("fails closed for timed_out and future non-healthy run statuses", () => {
    const steps = [missionStep("done", "completed"), missionStep("conditional-skip", "skipped")];
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "timed_out",
      stepRuns: rowsFor(steps, { "conditional-skip": { controlFlowSkipped: true } }),
    });
    expect(progress).toMatchObject({ resolvedSteps: 1, progressPct: 50 });
    expect(isRunStatusEligibleForSkippedProgress(null)).toBe(true);
    expect(isRunStatusEligibleForSkippedProgress("pending")).toBe(true);
    expect(isRunStatusEligibleForSkippedProgress("running")).toBe(true);
    expect(isRunStatusEligibleForSkippedProgress("completed")).toBe(true);
    expect(isRunStatusEligibleForSkippedProgress("failed")).toBe(false);
    expect(isRunStatusEligibleForSkippedProgress("cancelled")).toBe(false);
    expect(isRunStatusEligibleForSkippedProgress("timed_out")).toBe(false);
  });

  it("matches repeated iteration rows by stepRunId before falling back to stepId", () => {
    const steps = [missionStep("done", "completed"), missionStep("reworked-skip", "skipped", "sr-current")];
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "completed",
      stepRuns: [
        { id: "sr-old", stepId: "reworked-skip", metadata: { failureCascadeSkipped: true } },
        { id: "sr-current", stepId: "reworked-skip", metadata: { controlFlowSkipped: true } },
      ],
    });
    expect(progress).toMatchObject({ resolvedSteps: 2, progressPct: 100 });
  });

  it("falls back to stepId metadata only when stepRunId is absent", () => {
    const steps = [missionStep("done", "completed"), missionStep("legacy-skip", "skipped", null)];
    const progress = buildWorkflowRunProgress(steps, {
      runStatus: "completed",
      stepRuns: [{ id: "legacy-row", stepId: "legacy-skip", metadata: { failureCascadeSkipped: true } }],
    });
    expect(progress).toMatchObject({ resolvedSteps: 1, progressPct: 50 });
  });
});

describe("workflow harness summary skipped-step parity", () => {
  it("uses the same skip-eligibility rule as mission workflow progress", () => {
    const missionSteps = [
      missionStep("done", "completed"),
      missionStep("conditional-skip", "skipped"),
      missionStep("cascade-skip", "skipped"),
    ];
    const rows = [
      { id: "done-run", stepId: "done", metadata: null },
      { id: "conditional-skip-run", stepId: "conditional-skip", metadata: { controlFlowSkipped: true } },
      { id: "cascade-skip-run", stepId: "cascade-skip", metadata: { failureCascadeSkipped: true } },
    ];
    const progress = buildWorkflowRunProgress(missionSteps, { runStatus: "completed", stepRuns: rows });
    const harness = buildWorkflowRunHarnessSummary(
      { id: "run-1", status: "completed", startedAt: null, createdAt: NOW },
      [
        harnessStep("done", "completed"),
        harnessStep("conditional-skip", "skipped", { controlFlowSkipped: true }),
        harnessStep("cascade-skip", "skipped", { failureCascadeSkipped: true }),
      ],
      NOW,
    );
    expect(harness.skippedSteps).toBe(progress.skippedSteps);
    expect(harness.resolvedSteps).toBe(progress.resolvedSteps);
    expect(harness).toMatchObject({ completedSteps: 1, skippedSteps: 2, resolvedSteps: 2 });
  });
});
