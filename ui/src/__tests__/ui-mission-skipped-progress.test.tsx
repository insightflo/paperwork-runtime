// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../api/mission-workflow-types";
import { isWorkflowRunHarnessSummary, type WorkflowRunHarnessSummary } from "../api/workflowHarness";
import { MissionToolStepList } from "../components/missions/MissionToolStepList";
import { LiveWorkflowHarnessBar, toHarnessBarModel } from "../components/workflows/LiveWorkflowHarnessBar";
import { useWorkflowRunHarnessStatus, type UseWorkflowRunHarnessStatusResult } from "../hooks/useWorkflowRunHarnessStatus";
import { formatStepProgressLabel, resolveMissionProgress } from "../lib/mission-progress";

vi.mock("../hooks/useWorkflowRunHarnessStatus", () => ({ useWorkflowRunHarnessStatus: vi.fn() }));

const hookMock = vi.mocked(useWorkflowRunHarnessStatus);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function unmountHost() {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = host = null;
}

async function renderHtml(node: React.ReactElement): Promise<string> {
  await unmountHost();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host.innerHTML;
}

afterEach(async () => {
  await unmountHost();
  hookMock.mockReset();
});

function makeToolStep(
  stepId: string,
  name: string,
  phase: "completed" | "skipped" | "failed" | "pending",
): MissionWorkflowStep {
  return {
    stepId, name, type: "tool", agentId: "", dependencies: [], description: null,
    toolNames: ["demo-tool"], knowledgeBaseIds: [], status: phase, issueId: null, issue: null,
    workProducts: [], startedAt: null, completedAt: null, stepRunId: `sr-${stepId}`,
    toolProgress: {
      toolName: "demo-tool", phase, queueStatus: phase === "pending" ? "queued" : "settled",
      requestId: `req-${stepId}`, queuedAt: null, claimedAt: null, settledAt: null, completedAt: null,
      heartbeatRunId: null, retryCount: 0, success: phase === "completed" ? true : phase === "failed" ? false : null,
      argsPreview: null, outputPreview: null, error: phase === "failed" ? "boom" : null, artifactPath: null,
    },
  };
}

function makeToolRun(steps: MissionWorkflowStep[], overrides: Partial<MissionWorkflowRun> = {}): MissionWorkflowRun {
  const completedSteps = steps.filter((s) => s.status === "completed").length;
  const failedSteps = steps.filter((s) => s.status === "failed").length;
  const skippedSteps = steps.filter((s) => s.status === "skipped").length;
  return {
    id: overrides.id ?? "run-tool-skip", workflowId: "wf-1", companyId: "company-1", missionId: "mission-1",
    status: overrides.status ?? (failedSteps > 0 ? "failed" : "completed"), triggeredBy: "mission_start",
    startedAt: "2026-12-10T01:00:00.000Z", completedAt: "2026-12-10T01:05:00.000Z",
    createdAt: "2026-12-10T01:00:00.000Z", workflowName: "Tool Skip Pipeline", stepRuns: [], steps,
    progress: overrides.progress ?? {
      totalSteps: steps.length, pendingSteps: 0, runningSteps: 0, completedSteps, failedSteps, skippedSteps,
    },
  };
}

describe("resolveMissionProgress & formatStepProgressLabel", () => {
  it("resolves volcengine/openviking 8 completed + 1 skipped (total 9) to 9/9 (건너뜀 1) · 100%", () => {
    const server = resolveMissionProgress(
      { totalSteps: 9, completedSteps: 8, skippedSteps: 1, failedSteps: 0, resolvedSteps: 9, progressPct: 100 },
      "completed",
    );
    expect(server).toMatchObject({ resolvedSteps: 9, countedSkippedSteps: 1, progressPct: 100, isFullyResolved: true });
    expect(formatStepProgressLabel(server)).toBe("9/9 (건너뜀 1) · 100%");
    expect(
      resolveMissionProgress({ totalSteps: 9, completedSteps: 8, skippedSteps: 1, failedSteps: 0 }, "completed"),
    ).toEqual(server);
  });

  it("counts mid-run conditional skips (4 completed + 1 skipped / 9 = 56%)", () => {
    const mid = resolveMissionProgress({ totalSteps: 9, completedSteps: 4, skippedSteps: 1, failedSteps: 0 }, "running");
    expect(mid).toMatchObject({ resolvedSteps: 5, countedSkippedSteps: 1, progressPct: 56, isFullyResolved: false });
    expect(formatStepProgressLabel(mid)).toBe("5/9 (건너뜀 1) · 56%");
  });

  it("excludes skipped steps on failed or cancelled runs and never marks failed runs fully resolved", () => {
    const failed = resolveMissionProgress({ totalSteps: 9, completedSteps: 1, skippedSteps: 7, failedSteps: 1 }, "failed");
    expect(failed).toMatchObject({ resolvedSteps: 1, countedSkippedSteps: 0, progressPct: 11, isFullyResolved: false });
    expect(formatStepProgressLabel(failed)).toBe("1/9 · 11%");

    const cancelled = resolveMissionProgress({ totalSteps: 9, completedSteps: 4, skippedSteps: 5, failedSteps: 0 }, "cancelled");
    expect(cancelled).toMatchObject({ resolvedSteps: 4, countedSkippedSteps: 0, progressPct: 44, isFullyResolved: false });
    expect(formatStepProgressLabel(cancelled)).toBe("4/9 · 44%");
  });

  it("preserves exact legacy format when skippedSteps is 0 and respects server resolvedSteps override", () => {
    const noSkips = resolveMissionProgress({ totalSteps: 9, completedSteps: 8, skippedSteps: 0, failedSteps: 0 }, "running");
    expect(formatStepProgressLabel(noSkips)).toBe("8/9 · 89%");

    const cascadeExcluded = resolveMissionProgress(
      { totalSteps: 9, completedSteps: 8, skippedSteps: 1, failedSteps: 0, resolvedSteps: 8, progressPct: 89 },
      "completed",
    );
    expect(cascadeExcluded).toMatchObject({ countedSkippedSteps: 0, isFullyResolved: false });
    expect(formatStepProgressLabel(cascadeExcluded)).toBe("8/9 · 89%");
  });
});

describe("MissionToolStepList skipped step counting", () => {
  it("counts skipped tool steps when 0 failed and excludes them when a tool step failed", async () => {
    const cleanRun = makeToolRun([
      makeToolStep("t1", "Fetch data", "completed"),
      makeToolStep("t2", "Optional notify", "skipped"),
    ]);
    const cleanHtml = await renderHtml(
      createElement(MissionToolStepList, { workflowRuns: [cleanRun], selectedToolStepKey: null, onSelectToolStep: vi.fn() }),
    );
    expect(cleanHtml).toContain("2/2");
    expect(cleanHtml).toContain("건너뜀");

    const failedRun = makeToolRun([
      makeToolStep("t1", "Fetch data", "completed"),
      makeToolStep("t2", "Publish", "failed"),
      makeToolStep("t3", "Optional notify", "skipped"),
    ]);
    const failedHtml = await renderHtml(
      createElement(MissionToolStepList, { workflowRuns: [failedRun], selectedToolStepKey: null, onSelectToolStep: vi.fn() }),
    );
    expect(failedHtml).toContain("1/3");
  });
});

describe("LiveWorkflowHarnessBar & workflowHarness skipped progress", () => {
  const baseSummary: WorkflowRunHarnessSummary = {
    runId: "run-openviking", stallStatus: "healthy", idleMs: 0, route: "sharp", advisorGate: "g3_pass",
    successRatePct: 100, totalSteps: 9, completedSteps: 8, failedSteps: 0, stalledSteps: 0,
    evaluatedAt: "2026-12-10T05:00:00.000Z",
  };
  const baseHook: UseWorkflowRunHarnessStatusResult = {
    summary: null, isLoading: false, error: null, isFetching: false, refetch: vi.fn(),
  };

  it("displays 9/9 완료 (건너뜀 1) when resolvedSteps includes skipped, and preserves 8/9 완료 when no skips", async () => {
    const withSkip: WorkflowRunHarnessSummary = { ...baseSummary, skippedSteps: 1, resolvedSteps: 9 };
    expect(isWorkflowRunHarnessSummary(withSkip)).toBe(true);
    expect(isWorkflowRunHarnessSummary({ ...baseSummary, resolvedSteps: -1 })).toBe(false);

    hookMock.mockReturnValue({ ...baseHook, summary: withSkip });
    const htmlWithSkip = await renderHtml(
      createElement(LiveWorkflowHarnessBar, { runId: withSkip.runId, isRunning: false, fallback: "local" }),
    );
    expect(htmlWithSkip).toContain("9/9 완료 (건너뜀 1) · 실패 0 · 지연 0");
    expect(toHarnessBarModel(baseSummary).stepsLabel).toBe("8/9 완료 · 실패 0 · 지연 0");
    expect(toHarnessBarModel({ ...baseSummary, skippedSteps: 0, resolvedSteps: 8 }).stepsLabel).toBe("8/9 완료 · 실패 0 · 지연 0");
  });
});

describe("mission-progress.ts hygiene", () => {
  it("contains zero raw hex colors, zero slate utility classes, and stays under 75 lines", () => {
    const src = readFileSync(path.resolve(import.meta.dirname, "../lib/mission-progress.ts"), "utf8");
    expect(src.trimEnd().split("\n").length).toBeLessThan(75);
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(src).not.toMatch(/\bslate-\d/);
  });
});
