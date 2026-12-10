// @vitest-environment node
import type { Issue } from "@paperwork/shared";
import { describe, expect, it, vi } from "vitest";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../api/mission-workflow-types";
import {
  buildMissionWorkRows,
  compareIssueCreatedAt,
  formatStepDuration,
  parseTimestampMs,
} from "../components/missions/mission-work-order";

function makeIssue(overrides: Partial<Issue> & Pick<Issue, "id" | "title">): Issue {
  const createdAt = overrides.createdAt ?? new Date("2026-12-10T09:00:00.000Z");
  return {
    id: overrides.id, companyId: "company-1", projectId: null, projectWorkspaceId: null, goalId: null,
    parentId: overrides.parentId ?? null, title: overrides.title, description: null,
    status: overrides.status ?? "todo", priority: overrides.priority ?? "medium",
    assigneeAgentId: null, assigneeUserId: null, checkoutRunId: null, executionRunId: null,
    executionAgentNameKey: null, executionLockedAt: null, createdByAgentId: null, createdByUserId: null,
    issueNumber: overrides.issueNumber ?? null, identifier: overrides.identifier ?? null, requestDepth: 0,
    billingCode: null, assigneeAdapterOverrides: null, executionWorkspaceId: null,
    executionWorkspacePreference: null, executionWorkspaceSettings: null,
    startedAt: overrides.startedAt ?? null, completedAt: overrides.completedAt ?? null,
    cancelledAt: null, hiddenAt: null, createdAt, updatedAt: overrides.updatedAt ?? createdAt,
  };
}

function makeStep(overrides: Partial<MissionWorkflowStep> & Pick<MissionWorkflowStep, "stepId" | "name" | "type">): MissionWorkflowStep {
  return {
    stepId: overrides.stepId, name: overrides.name, type: overrides.type,
    agentId: overrides.type === "agent" ? "agent-1" : "", dependencies: [], description: null,
    toolNames: overrides.type === "tool" ? ["run-tool"] : [], knowledgeBaseIds: [],
    status: overrides.status ?? "completed", issueId: overrides.issueId ?? null, issue: overrides.issue ?? null,
    workProducts: [], startedAt: overrides.startedAt ?? null, completedAt: overrides.completedAt ?? null,
    stepRunId: overrides.stepRunId ?? `sr-${overrides.stepId}`,
    iterationIndex: overrides.iterationIndex, toolProgress: overrides.toolProgress,
  };
}

function makeRun(overrides: Partial<MissionWorkflowRun> & Pick<MissionWorkflowRun, "id" | "steps">): MissionWorkflowRun {
  return {
    id: overrides.id, workflowId: "wf-1", companyId: "company-1", missionId: "mission-1",
    status: overrides.status ?? "running", triggeredBy: "mission_start",
    startedAt: overrides.startedAt ?? "2026-12-10T09:00:00.000Z", completedAt: overrides.completedAt ?? null,
    createdAt: overrides.createdAt ?? "2026-12-10T09:00:00.000Z", workflowName: overrides.workflowName ?? "Main Pipeline",
    stepRuns: [], steps: overrides.steps,
    progress: { totalSteps: overrides.steps.length, pendingSteps: 0, runningSteps: 0, completedSteps: 0, failedSteps: 0, skippedSteps: 0 },
  };
}

describe("mission-work-order pure helpers", () => {
  it("interleaves agent and tool steps chronologically and places pending steps last by defIndex", () => {
    const issue1 = makeIssue({ id: "i-1", title: "Plan", identifier: "PAP-1", startedAt: new Date("2026-12-10T09:00:00.000Z") });
    const issue3 = makeIssue({ id: "i-3", title: "Synthesize", identifier: "PAP-3", startedAt: new Date("2026-12-10T09:05:00.000Z") });
    const run = makeRun({
      id: "run-1",
      steps: [
        makeStep({ stepId: "pending-tool", name: "Publish", type: "tool", status: "pending" }),
        makeStep({ stepId: "agent-3", name: "Synthesize", type: "agent", issueId: "i-3", startedAt: "2026-12-10T09:05:00.000Z" }),
        makeStep({ stepId: "tool-2", name: "Fetch RSS", type: "tool", startedAt: "2026-12-10T09:02:00.000Z", completedAt: "2026-12-10T09:03:00.000Z" }),
        makeStep({ stepId: "agent-1", name: "Plan", type: "agent", issueId: "i-1", startedAt: "2026-12-10T09:00:00.000Z" }),
      ],
    });

    const result = buildMissionWorkRows({ runs: [run], issues: [issue3, issue1] });

    expect(result.rows.map((r) => (r.kind === "agent_step" || r.kind === "tool_step" ? `${r.stepNumber}:${r.step.stepId}` : r.kind))).toEqual([
      "1:agent-1", "2:tool-2", "3:agent-3", "4:pending-tool",
    ]);
    expect(result).toMatchObject({ totalCount: 4, agentCount: 2, toolCount: 2, firstSelectableIssueId: "i-1" });
  });

  it("moves reworked steps (iterationIndex > 0) to their latest execution timestamp slot", () => {
    const draft = makeIssue({ id: "i-draft", title: "Draft" });
    const review = makeIssue({ id: "i-review", title: "QA Review" });
    const run = makeRun({
      id: "run-rework",
      steps: [
        makeStep({ stepId: "draft", name: "Draft", type: "agent", issueId: "i-draft", iterationIndex: 1, startedAt: "2026-12-10T09:10:00.000Z" }),
        makeStep({ stepId: "lint", name: "Lint", type: "tool", startedAt: "2026-12-10T09:02:00.000Z" }),
        makeStep({ stepId: "qa", name: "QA Review", type: "agent", issueId: "i-review", startedAt: "2026-12-10T09:05:00.000Z" }),
      ],
    });

    const result = buildMissionWorkRows({ runs: [run], issues: [draft, review] });

    expect(result.rows.map((r) => (r.kind === "agent_step" || r.kind === "tool_step" ? `${r.stepNumber}:${r.step.stepId}` : r.kind))).toEqual([
      "1:lint", "2:qa", "3:draft",
    ]);
  });

  it("claims all step issueIds in Pass 1 to prevent duplicate nesting and sorts grandchildren by createdAt", () => {
    const step1Issue = makeIssue({ id: "i-s1", title: "Step 1", createdAt: new Date("2026-12-10T09:00:00.000Z") });
    const step2AlsoChild = makeIssue({ id: "i-s2", parentId: "i-s1", title: "Step 2 (child)", createdAt: new Date("2026-12-10T09:01:00.000Z") });
    const childB = makeIssue({ id: "i-cb", parentId: "i-s1", title: "Child B", createdAt: new Date("2026-12-10T09:04:00.000Z") });
    const childA = makeIssue({ id: "i-ca", parentId: "i-s1", title: "Child A", createdAt: new Date("2026-12-10T09:02:00.000Z") });
    const grand2 = makeIssue({ id: "i-g2", parentId: "i-ca", title: "Grand 2", createdAt: new Date("2026-12-10T09:07:00.000Z") });
    const grand1 = makeIssue({ id: "i-g1", parentId: "i-ca", title: "Grand 1", createdAt: new Date("2026-12-10T09:05:00.000Z") });
    const run = makeRun({
      id: "run-tree",
      steps: [
        makeStep({ stepId: "s1", name: "Step 1", type: "agent", issueId: "i-s1", startedAt: "2026-12-10T09:00:00.000Z" }),
        makeStep({ stepId: "s2", name: "Step 2", type: "agent", issueId: "i-s2", startedAt: "2026-12-10T09:03:00.000Z" }),
      ],
    });

    const result = buildMissionWorkRows({ runs: [run], issues: [grand2, childB, step2AlsoChild, grand1, childA, step1Issue] });

    expect(
      result.rows.map((r) =>
        r.kind === "agent_step"
          ? `agent:${r.issue?.id}:d${r.depth}:c${Number(r.hasChildren)}`
          : r.kind === "issue"
            ? `issue:${r.issue.id}:d${r.depth}:anc=${r.ancestorIds.join(">")}`
            : r.kind,
      ),
    ).toEqual([
      "agent:i-s1:d0:c1", "issue:i-ca:d1:anc=i-s1", "issue:i-g1:d2:anc=i-s1>i-ca",
      "issue:i-g2:d2:anc=i-s1>i-ca", "issue:i-cb:d1:anc=i-s1", "agent:i-s2:d0:c0",
    ]);
    expect(result.rows.filter((r) => (r.kind === "agent_step" ? r.issue?.id : r.kind === "issue" ? r.issue.id : null) === "i-s2")).toHaveLength(1);
  });

  it("emits stacked run_headers across multi-run missions and groups unclaimed [OVERSIGHT] issues once under other_header", () => {
    const oversight = makeIssue({ id: "i-ov", title: "[OVERSIGHT] Check KPIs", createdAt: new Date("2026-12-10T08:30:00.000Z") });
    const runOlder = makeRun({
      id: "run-older", status: "completed", startedAt: "2026-12-10T08:00:00.000Z", workflowName: "Run Alpha",
      steps: [makeStep({ stepId: "t-old", name: "Old tool", type: "tool", stepRunId: "sr-old", startedAt: "2026-12-10T08:01:00.000Z" })],
    });
    const runActive = makeRun({
      id: "run-active", status: "running", startedAt: "2026-12-10T09:00:00.000Z", workflowName: "Run Beta",
      steps: [makeStep({ stepId: "t-new", name: "Active tool", type: "tool", stepRunId: "sr-new", startedAt: "2026-12-10T09:01:00.000Z" })],
    });

    const result = buildMissionWorkRows({ runs: [runOlder, runActive], issues: [oversight] });

    expect(
      result.rows.map((r) =>
        r.kind === "run_header" ? `run:${r.run.id}`
          : r.kind === "tool_step" ? `tool:${r.selectionKey}`
            : r.kind === "other_header" ? `other:${r.label}:${r.count}`
              : r.kind === "issue" ? `issue:${r.issue.id}` : r.kind,
      ),
    ).toEqual([
      "run:run-active", "tool:sr-new", "run:run-older", "tool:sr-old", "other:Other mission issues:1", "issue:i-ov",
    ]);
  });

  it("keeps formatStepDuration pure (never calls Date.now) and validates parseTimestampMs & compareIssueCreatedAt", () => {
    const nowSpy = vi.spyOn(Date, "now");
    expect(formatStepDuration("2026-12-10T09:00:00.000Z", null)).toBeNull();
    expect(formatStepDuration(null, "2026-12-10T09:00:05.000Z")).toBeNull();
    expect(formatStepDuration("2026-12-10T09:00:00.000Z", "2026-12-10T09:00:00.200Z")).toBe("<1s");
    expect(formatStepDuration("2026-12-10T09:00:00.000Z", "2026-12-10T09:00:12.000Z")).toBe("12s");
    expect(formatStepDuration("2026-12-10T09:00:00.000Z", "2026-12-10T09:02:05.000Z")).toBe("2m 5s");
    expect(formatStepDuration("2026-12-10T09:00:00.000Z", "2026-12-10T10:05:00.000Z")).toBe("1h 5m");
    expect(nowSpy).not.toHaveBeenCalled();
    nowSpy.mockRestore();

    expect(parseTimestampMs(null)).toBeNull();
    expect(parseTimestampMs("   ")).toBeNull();
    expect(parseTimestampMs("not-a-date")).toBeNull();
    expect(parseTimestampMs(new Date("2026-12-10T09:00:00.000Z"))).toBe(Date.parse("2026-12-10T09:00:00.000Z"));

    const a = makeIssue({ id: "a", title: "A", identifier: "PAP-1", createdAt: new Date("2026-12-10T09:00:00.000Z") });
    const b = makeIssue({ id: "b", title: "B", identifier: "PAP-2", createdAt: new Date("2026-12-10T09:00:00.000Z") });
    expect(compareIssueCreatedAt(a, b)).toBeLessThan(0);
  });
});
