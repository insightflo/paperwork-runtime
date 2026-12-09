// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../api/mission-workflow-types";
import { MissionWorkTab } from "../components/missions/MissionWorkTab";

const treeState = vi.hoisted(() => ({
  issues: [] as Array<{ id: string; title: string }>,
  lastAutoSelect: undefined as boolean | undefined,
  autoSelectFiredCount: 0,
}));

vi.mock("../components/MissionIssueTree", () => ({
  MissionIssueTree: ({
    missionId, selectedIssueId, onSelectIssue, autoSelect = true,
  }: {
    missionId: string; selectedIssueId?: string | null; onSelectIssue?: (id: string) => void; autoSelect?: boolean;
  }) => {
    treeState.lastAutoSelect = autoSelect;
    useEffect(() => {
      if (!autoSelect || treeState.issues.length === 0 || !onSelectIssue) return;
      if (selectedIssueId && treeState.issues.some((i) => i.id === selectedIssueId)) return;
      treeState.autoSelectFiredCount += 1;
      onSelectIssue(treeState.issues[0].id);
    }, [autoSelect, onSelectIssue, selectedIssueId]);

    if (treeState.issues.length === 0) {
      return <div data-testid="issue-tree-empty">No work items linked to this mission.</div>;
    }
    return (
      <div data-testid="issue-tree" data-mission-id={missionId} data-auto-select={String(autoSelect)}>
        {treeState.issues.map((issue) => (
          <button key={issue.id} type="button" data-selected={String(selectedIssueId === issue.id)} onClick={() => onSelectIssue?.(issue.id)}>
            {issue.title}
          </button>
        ))}
      </div>
    );
  },
}));

vi.mock("../components/MissionIssueInspector", () => ({
  MissionIssueInspector: ({ issueId }: { issueId?: string | null }) => (
    <section data-testid="issue-inspector">Issue inspector: {issueId ?? "none"}</section>
  ),
}));

function makeToolStep(overrides: Partial<MissionWorkflowStep> = {}): MissionWorkflowStep {
  return {
    stepId: "collect-news", name: "Collect AI news", type: "tool", agentId: "", dependencies: [],
    description: "Fetch daily headlines from configured RSS feeds.", toolNames: ["fetch-feeds"],
    knowledgeBaseIds: [], status: "completed", issueId: null, issue: null, workProducts: [],
    startedAt: "2026-12-09T08:00:02.000Z", completedAt: "2026-12-09T08:00:14.000Z", stepRunId: "sr-collect",
    toolProgress: {
      toolName: "fetch-feeds", phase: "completed", queueStatus: "settled", requestId: "req-101",
      queuedAt: "2026-12-09T08:00:00.000Z", claimedAt: "2026-12-09T08:00:01.000Z",
      settledAt: "2026-12-09T08:00:14.000Z", completedAt: "2026-12-09T08:00:14.000Z",
      heartbeatRunId: "hb-12345678-abcd", retryCount: 0, success: true,
      argsPreview: '{"feed":"ai-daily","apiKey":"[REDACTED]"}', outputPreview: '{"items":12,"status":"ok"}',
      error: null, artifactPath: "~/artifacts/news-digest.json",
    },
    ...overrides,
  };
}

function makeWorkflowRun(steps: MissionWorkflowStep[]): MissionWorkflowRun {
  return {
    id: "run-001", workflowId: "wf-001", companyId: "company-1", missionId: "mission-1",
    status: "running", triggeredBy: "mission_start", startedAt: "2026-12-09T08:00:00.000Z",
    completedAt: null, createdAt: "2026-12-09T08:00:00.000Z", workflowName: "Daily News Pipeline",
    stepRuns: [], steps,
    progress: { totalSteps: steps.length, pendingSteps: 0, runningSteps: 1, completedSteps: 1, failedSteps: 1, skippedSteps: 0 },
  };
}

function Harness({
  workflowRuns, initialIssueId = null, initialToolStepKey = null, onSelectIssueSpy, onSelectToolStepSpy,
}: {
  workflowRuns: MissionWorkflowRun[]; initialIssueId?: string | null; initialToolStepKey?: string | null;
  onSelectIssueSpy?: (id: string | null) => void; onSelectToolStepSpy?: (key: string | null) => void;
}) {
  const [issueId, setIssueId] = useState<string | null>(initialIssueId);
  const [toolStepKey, setToolStepKey] = useState<string | null>(initialToolStepKey);
  return (
    <MissionWorkTab
      missionId="mission-1"
      workflowRuns={workflowRuns}
      selectedIssueId={issueId}
      onSelectIssue={(id) => { onSelectIssueSpy?.(id); setIssueId(id); }}
      selectedToolStepKey={toolStepKey}
      onSelectToolStep={(key) => { onSelectToolStepSpy?.(key); setToolStepKey(key); }}
    />
  );
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  treeState.issues = [];
  treeState.lastAutoSelect = undefined;
  treeState.autoSelectFiredCount = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const findButton = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes(text));

describe("MissionWorkTab tool step visibility & selection (MW-1)", () => {
  it("renders tool steps with phase labels, tool names, counts, retry badge, and opens inspector on click", async () => {
    const baseProgress = makeToolStep().toolProgress!;
    const run = makeWorkflowRun([
      makeToolStep(),
      makeToolStep({
        stepId: "qa-check", name: "Validate digest", stepRunId: "sr-qa", status: "running",
        completedAt: null, toolNames: ["run-qa"],
        toolProgress: { ...baseProgress, toolName: "run-qa", phase: "running", completedAt: null, settledAt: null, retryCount: 1, success: null },
      }),
      makeToolStep({
        stepId: "publish-step", name: "Publish digest", stepRunId: "sr-publish", status: "failed",
        toolNames: ["publish-webhook"],
        toolProgress: {
          ...baseProgress, toolName: "publish-webhook", phase: "failed", retryCount: 2, success: false,
          argsPreview: '{"endpoint":"https://example.test","token":"[REDACTED]"}',
          outputPreview: '{"httpStatus":502}',
          error: "Upstream timeout after 30s (token=[REDACTED])",
          artifactPath: "~/artifacts/publish-error.log",
        },
      }),
    ]);

    await act(async () => { root.render(<Harness workflowRuns={[run]} />); });

    expect(host.textContent).toContain("Tool steps");
    expect(host.textContent).toContain("1/3");
    expect(host.textContent).toContain("실행 중 1");
    expect(host.textContent).toContain("fetch-feeds");
    expect(host.textContent).toContain("run-qa");
    expect(host.textContent).toContain("publish-webhook");
    expect(host.textContent).toContain("완료");
    expect(host.textContent).toContain("실패");
    expect(findButton("Publish digest")?.textContent).toContain("2");

    await act(async () => { findButton("Publish digest")!.click(); });

    expect(host.querySelector('[data-testid="issue-inspector"]')).toBeNull();
    expect(host.textContent).toContain("Progress timeline");
    expect(host.textContent).toContain("Retry 2");
    expect(host.textContent).toContain('{"endpoint":"https://example.test","token":"[REDACTED]"}');
    expect(host.textContent).toContain('{"httpStatus":502}');
    expect(host.textContent).toContain("Upstream timeout after 30s (token=[REDACTED])");
    expect(host.textContent).toContain("~/artifacts/publish-error.log");
  });

  it("renders tool-only mission (0 issues, >=1 tool step) cleanly and inspects selected step", async () => {
    const run = makeWorkflowRun([makeToolStep()]);
    await act(async () => { root.render(<Harness workflowRuns={[run]} />); });

    expect(host.querySelector('[data-testid="issue-tree-empty"]')?.textContent).toContain("No work items linked");
    expect(host.textContent).toContain("Collect AI news");

    await act(async () => { findButton("Collect AI news")!.click(); });

    expect(host.textContent).toContain("Progress timeline");
    expect(host.textContent).toContain('{"items":12,"status":"ok"}');
    expect(host.textContent).toContain("~/artifacts/news-digest.json");
  });

  it("disables MissionIssueTree autoSelect for ?toolStep= deep links and switches back when an issue is clicked", async () => {
    treeState.issues = [{ id: "issue-1", title: "Analyze evidence" }];
    const onSelectIssueSpy = vi.fn();
    const onSelectToolStepSpy = vi.fn();
    const run = makeWorkflowRun([makeToolStep()]);

    await act(async () => {
      root.render(
        <Harness
          workflowRuns={[run]}
          initialToolStepKey="sr-collect"
          onSelectIssueSpy={onSelectIssueSpy}
          onSelectToolStepSpy={onSelectToolStepSpy}
        />,
      );
    });

    expect(treeState.lastAutoSelect).toBe(false);
    expect(treeState.autoSelectFiredCount).toBe(0);
    expect(onSelectIssueSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="issue-inspector"]')).toBeNull();
    expect(host.textContent).toContain("Progress timeline");

    await act(async () => { findButton("Analyze evidence")!.click(); });

    expect(onSelectToolStepSpy).toHaveBeenCalledWith(null);
    expect(onSelectIssueSpy).toHaveBeenCalledWith("issue-1");
    expect(treeState.lastAutoSelect).toBe(true);
    expect(host.querySelector('[data-testid="issue-inspector"]')?.textContent).toContain("Issue inspector: issue-1");
  });

  it("enforces Gate 1 static guards: tool-step components never access .stepRuns and MissionDetail reuses revisionRunData", () => {
    const uiSrc = path.resolve(import.meta.dirname, "..");
    for (const rel of ["components/missions/MissionToolStepList.tsx", "components/missions/MissionToolStepInspector.tsx"]) {
      const src = readFileSync(path.join(uiSrc, rel), "utf8");
      expect(src, `${rel} must never access .stepRuns`).not.toMatch(/\.stepRuns\b/);
    }
    const missionDetailSrc = readFileSync(path.join(uiSrc, "pages/MissionDetail.tsx"), "utf8");
    expect(missionDetailSrc).toContain('searchParams.get("toolStep")');
    expect(missionDetailSrc).toContain("workflowRuns={revisionRunData ?? []}");
    expect(missionDetailSrc.match(/missionsApi\.listWorkflowRuns/g)?.length).toBe(1);
  });
});
