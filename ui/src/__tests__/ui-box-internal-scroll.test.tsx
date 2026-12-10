// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../api/mission-workflow-types";
import { MissionToolStepInspector } from "../components/missions/MissionToolStepInspector";
import { MissionToolStepList } from "../components/missions/MissionToolStepList";

const UI_SRC = path.resolve(import.meta.dirname, "..");

interface ScrollTargetContract {
  relPath: string;
  minFocusableRegions: number;
  requiredPatterns: RegExp[];
}

const SCROLL_TARGETS: ScrollTargetContract[] = [
  {
    relPath: "components/MissionIssueInspector.tsx",
    minFocusableRegions: 1,
    requiredPatterns: [
      /xl:max-h-\[calc\(100dvh-14rem\)\]\s+xl:overflow-y-auto/,
      /max-h-\[min\(20rem,34dvh\)\]\s+overflow-y-auto/,
      /aria-label="Selected work item description"/,
    ],
  },
  {
    relPath: "components/MissionIssueTree.tsx",
    minFocusableRegions: 1,
    requiredPatterns: [
      /max-h-\[min\(28rem,44dvh\)\]\s+overflow-y-auto/,
      /aria-label="Mission work items list"/,
    ],
  },
  {
    relPath: "components/MissionExecutionOverview.tsx",
    minFocusableRegions: 2,
    requiredPatterns: [
      /max-h-\[min\(18rem,30dvh\)\]\s+overflow-y-auto/,
      /max-h-\[min\(26rem,42dvh\)\]\s+overflow-y-auto/,
    ],
  },
  {
    relPath: "components/MissionDecisionLogPanel.tsx",
    minFocusableRegions: 2,
    requiredPatterns: [
      /max-h-\[min\(24rem,40dvh\)\]\s+overflow-y-auto/,
      /max-h-\[min\(20rem,34dvh\)\]\s+overflow-auto/,
    ],
  },
  {
    relPath: "pages/IssueDetail.tsx",
    minFocusableRegions: 2,
    requiredPatterns: [
      /max-h-\[38dvh\]\s+overflow-y-auto/,
      /timelineClassName="max-h-\[min\(36rem,52dvh\)\]\s+overflow-y-auto/,
      /max-h-\[min\(24rem,40dvh\)\]\s+overflow-y-auto/,
    ],
  },
  {
    relPath: "components/agent-detail/LogViewer.tsx",
    minFocusableRegions: 6,
    requiredPatterns: [
      /max-h-\[min\(18rem,32dvh\)\]\s+overflow-y-auto/,
      /max-h-\[min\(20rem,36dvh\)\]\s+overflow-y-auto/,
    ],
  },
  {
    relPath: "components/agent-detail/RunViews.tsx",
    minFocusableRegions: 2,
    requiredPatterns: [/max-h-\[min\(20rem,36dvh\)\]\s+overflow-y-auto/],
  },
  {
    relPath: "components/agent-detail/RunSessionAndIssues.tsx",
    minFocusableRegions: 2,
    requiredPatterns: [/max-h-\[min\(18rem,32dvh\)\]\s+overflow-y-auto/],
  },
  {
    relPath: "components/OperatorDecisionCard.tsx",
    minFocusableRegions: 1,
    requiredPatterns: [/max-h-\[min\(16rem,28dvh\)\]\s+overflow-y-auto/],
  },
  {
    relPath: "pages/MemoryAndSkillsReview.tsx",
    minFocusableRegions: 2,
    requiredPatterns: [/max-h-\[min\(24rem,42dvh\)\]\s+overflow-auto/],
  },
  {
    relPath: "components/missions/MissionWorkTab.tsx",
    minFocusableRegions: 1,
    requiredPatterns: [
      /max-h-\[min\(28rem,44dvh\)\]\s+overflow-y-auto/,
      /overscroll-contain/,
      /tabIndex=\{0\}/,
      /aria-label="Mission work items list"/,
    ],
  },
  {
    relPath: "components/missions/MissionToolStepList.tsx",
    minFocusableRegions: 1,
    requiredPatterns: [
      /max-h-\[min\(18rem,32dvh\)\]/,
      /overflow-y-auto/,
      /overscroll-contain/,
    ],
  },
  {
    relPath: "components/missions/MissionToolStepInspector.tsx",
    minFocusableRegions: 3,
    requiredPatterns: [
      /xl:max-h-\[calc\(100dvh-14rem\)\]\s+xl:overflow-y-auto/,
      /max-h-\[min\(18rem,32dvh\)\]\s+overflow-auto/,
      /max-h-\[min\(14rem,28dvh\)\]\s+overflow-y-auto/,
    ],
  },
];

describe("MW-2 bounded internal vertical scroll contracts", () => {
  it.each(SCROLL_TARGETS)(
    "$relPath enforces dvh max-h bounds, overflow-y/auto, keyboard tabIndex={0}, and zero h-screen",
    ({ relPath, minFocusableRegions, requiredPatterns }) => {
      const source = readFileSync(path.join(UI_SRC, relPath), "utf8");
      expect(source).toMatch(/overflow-(?:y-)?auto/);
      expect(source).toMatch(/max-h-\[[^\]]*\d+dvh[^\]]*\]/);
      expect(source).not.toMatch(/\bh-screen\b/);

      const focusableMatches = source.match(/tabIndex=\{0\}/g) ?? [];
      expect(focusableMatches.length).toBeGreaterThanOrEqual(minFocusableRegions);

      for (const pattern of requiredPatterns) {
        expect(source).toMatch(pattern);
      }
    },
  );

  it("renders keyboard-focusable bounded scroll regions in MissionToolStepList and MissionToolStepInspector", () => {
    const step: MissionWorkflowStep = {
      stepId: "collect",
      name: "Collect telemetry",
      type: "tool",
      agentId: "",
      dependencies: [],
      description: "Long description text for scroll box verification.",
      toolNames: ["fetch-data"],
      knowledgeBaseIds: [],
      status: "failed",
      issueId: null,
      issue: null,
      workProducts: [],
      startedAt: "2026-12-09T09:00:00.000Z",
      completedAt: "2026-12-09T09:00:05.000Z",
      stepRunId: "sr-1",
      toolProgress: {
        toolName: "fetch-data",
        phase: "failed",
        queueStatus: "settled",
        requestId: "req-1",
        queuedAt: "2026-12-09T09:00:00.000Z",
        claimedAt: "2026-12-09T09:00:01.000Z",
        settledAt: "2026-12-09T09:00:05.000Z",
        completedAt: "2026-12-09T09:00:05.000Z",
        heartbeatRunId: null,
        retryCount: 1,
        success: false,
        argsPreview: '{"q":"test"}',
        outputPreview: '{"rows":0}',
        error: "timeout",
        artifactPath: null,
      },
    };
    const run: MissionWorkflowRun = {
      id: "run-1",
      workflowId: "wf-1",
      companyId: "c-1",
      missionId: "m-1",
      status: "failed",
      triggeredBy: "manual",
      startedAt: "2026-12-09T09:00:00.000Z",
      completedAt: "2026-12-09T09:00:05.000Z",
      createdAt: "2026-12-09T09:00:00.000Z",
      workflowName: "Scroll Test Flow",
      stepRuns: [],
      steps: [step],
      progress: { totalSteps: 1, pendingSteps: 0, runningSteps: 0, completedSteps: 0, failedSteps: 1, skippedSteps: 0 },
    };

    const listHtml = renderToStaticMarkup(
      <MissionToolStepList workflowRuns={[run]} selectedToolStepKey="sr-1" onSelectToolStep={() => {}} /> as ReactNode,
    );
    expect(listHtml).toContain('tabindex="0"');
    expect(listHtml).toContain('role="region"');
    expect(listHtml).toContain("max-h-[min(18rem,32dvh)]");
    expect(listHtml).toContain("overflow-y-auto");
    expect(listHtml).not.toContain("h-screen");

    const inspectorHtml = renderToStaticMarkup(
      <MissionToolStepInspector step={step} workflowRun={run} /> as ReactNode,
    );
    expect(inspectorHtml).toContain('tabindex="0"');
    expect(inspectorHtml).toContain("xl:max-h-[calc(100dvh-14rem)]");
    expect(inspectorHtml).toContain("max-h-[min(14rem,28dvh)]");
    expect(inspectorHtml).toContain("max-h-[min(18rem,32dvh)]");
    expect(inspectorHtml).toContain("overflow-auto");
    expect(inspectorHtml).not.toContain("h-screen");
  });
});
