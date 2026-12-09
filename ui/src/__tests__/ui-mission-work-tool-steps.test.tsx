// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Issue } from "@paperwork/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveRunForIssue } from "../api/heartbeats";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../api/mission-workflow-types";
import { MissionWorkTab } from "../components/missions/MissionWorkTab";

const issueDataState = vi.hoisted(() => ({
  issues: [] as Issue[],
  isLoading: false,
  error: null as Error | null,
  liveRunsByIssueId: new Map<string, LiveRunForIssue[]>(),
}));

vi.mock("../components/MissionIssueTree", () => ({
  useMissionIssueData: () => ({
    selectedCompanyId: "company-1",
    issues: issueDataState.issues,
    isLoading: issueDataState.isLoading,
    error: issueDataState.error,
    liveRunsByIssueId: issueDataState.liveRunsByIssueId,
  }),
  MissionIssueRow: ({
    issue, selected, onSelect, stepIndex,
  }: {
    issue: Issue; selected: boolean; onSelect?: (id: string) => void; stepIndex?: number;
  }) => (
    <button
      type="button"
      data-row-kind="agent"
      data-issue-id={issue.id}
      aria-pressed={selected}
      onClick={() => onSelect?.(issue.id)}
    >
      {stepIndex != null ? `#${stepIndex} ` : ""}
      {issue.title}
    </button>
  ),
}));

vi.mock("../components/MissionIssueInspector", () => ({
  MissionIssueInspector: ({ issueId }: { issueId?: string | null }) => (
    <section data-testid="issue-inspector">Issue inspector: {issueId ?? "none"}</section>
  ),
}));

function makeIssue(overrides: Partial<Issue> & Pick<Issue, "id" | "title">): Issue {
  const createdAt = overrides.createdAt ?? new Date("2026-12-09T08:00:00.000Z");
  return {
    id: overrides.id, companyId: "company-1", projectId: null, projectWorkspaceId: null, goalId: null,
    parentId: overrides.parentId ?? null, title: overrides.title, description: null,
    status: overrides.status ?? "todo", priority: "medium", assigneeAgentId: null, assigneeUserId: null,
    checkoutRunId: null, executionRunId: null, executionAgentNameKey: null, executionLockedAt: null,
    createdByAgentId: null, createdByUserId: null, issueNumber: null, identifier: overrides.identifier ?? null,
    requestDepth: 0, billingCode: null, assigneeAdapterOverrides: null, executionWorkspaceId: null,
    executionWorkspacePreference: null, executionWorkspaceSettings: null,
    startedAt: overrides.startedAt ?? null, completedAt: overrides.completedAt ?? null,
    cancelledAt: null, hiddenAt: null, createdAt, updatedAt: createdAt,
  };
}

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

function makeAgentStep(overrides: Partial<MissionWorkflowStep> & Pick<MissionWorkflowStep, "stepId" | "name" | "issueId">): MissionWorkflowStep {
  return {
    stepId: overrides.stepId, name: overrides.name, type: "agent", agentId: "agent-1", dependencies: [],
    description: null, toolNames: [], knowledgeBaseIds: [], status: overrides.status ?? "completed",
    issueId: overrides.issueId, issue: null, workProducts: [],
    startedAt: overrides.startedAt ?? null, completedAt: overrides.completedAt ?? null,
    stepRunId: overrides.stepRunId ?? `sr-${overrides.stepId}`,
  };
}

function makeWorkflowRun(steps: MissionWorkflowStep[], overrides: Partial<MissionWorkflowRun> = {}): MissionWorkflowRun {
  return {
    id: overrides.id ?? "run-001", workflowId: "wf-001", companyId: "company-1", missionId: "mission-1",
    status: overrides.status ?? "running", triggeredBy: "mission_start",
    startedAt: overrides.startedAt ?? "2026-12-09T08:00:00.000Z", completedAt: overrides.completedAt ?? null,
    createdAt: overrides.createdAt ?? "2026-12-09T08:00:00.000Z", workflowName: overrides.workflowName ?? "Daily News Pipeline",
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
  issueDataState.issues = [];
  issueDataState.isLoading = false;
  issueDataState.error = null;
  issueDataState.liveRunsByIssueId = new Map();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const listButtons = () => [...host.querySelectorAll<HTMLButtonElement>('[role="region"][aria-label="Mission work items list"] button')];
const findButton = (text: string) => listButtons().find((btn) => btn.textContent?.includes(text));

describe("MissionWorkTab unified work list & tool-step selection (MW-UNIFY)", () => {
  it("interleaves Agent and Tool rows in DOM execution order (both Agent-first and Tool-first)", async () => {
    issueDataState.issues = [makeIssue({ id: "issue-agent", title: "Analyze evidence" })];
    const baseProgress = makeToolStep().toolProgress!;
    const agentFirstRun = makeWorkflowRun([
      makeToolStep({
        stepId: "publish-step", name: "Publish digest", stepRunId: "sr-publish", status: "failed",
        startedAt: "2026-12-09T09:05:00.000Z", completedAt: "2026-12-09T09:06:00.000Z", toolNames: ["publish-webhook"],
        toolProgress: {
          ...baseProgress, toolName: "publish-webhook", phase: "failed", queuedAt: "2026-12-09T09:05:00.000Z",
          claimedAt: "2026-12-09T09:05:01.000Z", settledAt: "2026-12-09T09:06:00.000Z", completedAt: "2026-12-09T09:06:00.000Z",
          retryCount: 2, success: false, argsPreview: '{"endpoint":"https://example.test","token":"[REDACTED]"}',
          outputPreview: '{"httpStatus":502}', error: "Upstream timeout (token=[REDACTED])", artifactPath: "~/artifacts/publish-error.log",
        },
      }),
      makeAgentStep({ stepId: "agent-step", name: "Analyze evidence", issueId: "issue-agent", startedAt: "2026-12-09T09:00:00.000Z" }),
    ]);

    const onSelectIssueSpy = vi.fn();
    const onSelectToolStepSpy = vi.fn();
    await act(async () => {
      root.render(
        <Harness workflowRuns={[agentFirstRun]} initialIssueId="issue-agent" onSelectIssueSpy={onSelectIssueSpy} onSelectToolStepSpy={onSelectToolStepSpy} />,
      );
    });

    expect(host.textContent).toContain("전체 2 · 에이전트 1 · 도구 1");
    expect(listButtons().map((b) => b.textContent ?? "")).toEqual([
      expect.stringContaining("Analyze evidence"),
      expect.stringContaining("Publish digest"),
    ]);

    await act(async () => { findButton("Publish digest")!.click(); });

    expect(onSelectToolStepSpy).toHaveBeenCalledWith("sr-publish");
    expect(onSelectIssueSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="issue-inspector"]')).toBeNull();
    expect(host.textContent).toContain("Progress timeline");
    expect(host.textContent).toContain("Retry 2");
    expect(host.textContent).toContain("실패");
    expect(host.textContent).toContain('{"endpoint":"https://example.test","token":"[REDACTED]"}');

    await act(async () => { findButton("Analyze evidence")!.click(); });

    expect(onSelectToolStepSpy).toHaveBeenCalledWith(null);
    expect(onSelectIssueSpy).toHaveBeenCalledWith("issue-agent");
    expect(host.querySelector('[data-testid="issue-inspector"]')?.textContent).toContain("Issue inspector: issue-agent");

    const toolFirstRun = makeWorkflowRun([
      makeAgentStep({ stepId: "agent-step", name: "Analyze evidence", issueId: "issue-agent", startedAt: "2026-12-09T08:10:00.000Z" }),
      makeToolStep({ stepId: "collect-news", name: "Collect AI news", stepRunId: "sr-collect" }),
    ]);
    await act(async () => { root.render(<Harness key="tool-first" workflowRuns={[toolFirstRun]} initialIssueId="issue-agent" />); });

    expect(listButtons().map((b) => b.textContent ?? "")).toEqual([
      expect.stringContaining("Collect AI news"),
      expect.stringContaining("Analyze evidence"),
    ]);
  });

  it("renders tool-only mission cleanly without empty-state fallback and opens inspector on click", async () => {
    const run = makeWorkflowRun([makeToolStep()]);
    await act(async () => { root.render(<Harness workflowRuns={[run]} />); });

    expect(host.textContent).not.toContain("No work items linked");
    expect(host.textContent).toContain("전체 1 · 에이전트 0 · 도구 1");
    await act(async () => { findButton("Collect AI news")!.click(); });

    expect(host.textContent).toContain("Progress timeline");
    expect(host.textContent).toContain('{"items":12,"status":"ok"}');
    expect(host.textContent).toContain("~/artifacts/news-digest.json");
  });

  it("shows cross-run ?toolStep= rows while suppressing autoSelect, and recovers stale ?issue= when no toolStep is active", async () => {
    issueDataState.issues = [makeIssue({ id: "issue-valid", title: "Valid issue" })];
    const run1 = makeWorkflowRun(
      [makeAgentStep({ stepId: "s-run1", name: "Valid issue", issueId: "issue-valid", startedAt: "2026-12-09T09:00:00.000Z" })],
      { id: "run-001", status: "running", startedAt: "2026-12-09T09:00:00.000Z", workflowName: "Run One" },
    );
    const run2 = makeWorkflowRun(
      [makeToolStep({ stepId: "tool-run2", name: "Run Two Tool", stepRunId: "sr-run2" })],
      { id: "run-002", status: "completed", startedAt: "2026-12-09T08:00:00.000Z", workflowName: "Run Two" },
    );
    const onSelectIssueSpy = vi.fn();

    await act(async () => {
      root.render(
        <Harness key="deep-link" workflowRuns={[run1, run2]} initialIssueId="stale-missing" initialToolStepKey="sr-run2" onSelectIssueSpy={onSelectIssueSpy} />,
      );
    });

    expect(host.textContent).toContain("Run One");
    expect(host.textContent).toContain("Run Two");
    expect(findButton("Run Two Tool")?.getAttribute("aria-pressed")).toBe("true");
    expect(onSelectIssueSpy).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Progress timeline");

    const recoverySpy = vi.fn();
    await act(async () => {
      root.render(<Harness key="stale-recovery" workflowRuns={[run1, run2]} initialIssueId="stale-missing" onSelectIssueSpy={recoverySpy} />);
    });

    expect(recoverySpy).toHaveBeenCalledWith("issue-valid");
    expect(host.querySelector('[data-testid="issue-inspector"]')?.textContent).toContain("Issue inspector: issue-valid");
  });

  it("enforces Gate 1 static guards: mission work components never access .stepRuns and MissionDetail reuses revisionRunData", () => {
    const uiSrc = path.resolve(import.meta.dirname, "..");
    for (const rel of [
      "components/missions/MissionToolStepList.tsx",
      "components/missions/MissionToolStepInspector.tsx",
      "components/missions/mission-work-order.ts",
      "components/missions/MissionWorkStepRow.tsx",
      "components/missions/MissionWorkTab.tsx",
    ]) {
      const src = readFileSync(path.join(uiSrc, rel), "utf8");
      expect(src, `${rel} must never access .stepRuns`).not.toMatch(/\.stepRuns\b/);
    }
    const missionDetailSrc = readFileSync(path.join(uiSrc, "pages/MissionDetail.tsx"), "utf8");
    expect(missionDetailSrc).toContain('searchParams.get("toolStep")');
    expect(missionDetailSrc).toContain("workflowRuns={revisionRunData ?? []}");
    expect(missionDetailSrc.match(/missionsApi\.listWorkflowRuns/g)?.length).toBe(1);
  });
});
