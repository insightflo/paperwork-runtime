import type { Issue } from "@paperwork/shared";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../../api/mission-workflow-types";

export type MissionWorkRow =
  | { kind: "run_header"; key: string; run: MissionWorkflowRun; runIndex: number }
  | {
      kind: "agent_step"; key: string; run: MissionWorkflowRun; step: MissionWorkflowStep;
      stepNumber: number; issue: Issue | null; issueId: string | null;
      depth: 0; hasChildren: boolean; ancestorIds: readonly string[];
    }
  | { kind: "tool_step"; key: string; run: MissionWorkflowRun; step: MissionWorkflowStep; stepNumber: number; selectionKey: string }
  | { kind: "other_header"; key: string; label: string; count: number }
  | { kind: "issue"; key: string; issue: Issue; depth: number; hasChildren: boolean; ancestorIds: readonly string[] };

export interface MissionWorkOrderResult {
  rows: MissionWorkRow[];
  totalCount: number;
  agentCount: number;
  toolCount: number;
  firstSelectableIssueId: string | null;
}

export function parseTimestampMs(v: Date | string | null | undefined): number | null {
  if (v == null) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v !== "string" || !v.trim()) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

function compareNullableAsc(a: number | null, b: number | null): number {
  if (a !== null && b !== null) return a - b;
  return a !== null ? -1 : b !== null ? 1 : 0;
}

export function compareIssueCreatedAt(a: Issue, b: Issue): number {
  const timeCmp = compareNullableAsc(parseTimestampMs(a.createdAt), parseTimestampMs(b.createdAt));
  if (timeCmp !== 0) return timeCmp;
  return (a.identifier ?? a.id).localeCompare(b.identifier ?? b.id) || a.id.localeCompare(b.id);
}

export function formatStepDuration(startedAt?: Date | string | null, completedAt?: Date | string | null): string | null {
  const startMs = parseTimestampMs(startedAt);
  const endMs = parseTimestampMs(completedAt);
  if (startMs === null || endMs === null) return null;
  const totalSec = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (totalSec < 1) return "<1s";
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function compareWorkflowRuns(a: MissionWorkflowRun, b: MissionWorkflowRun): number {
  const rank = (s: MissionWorkflowRun["status"]) => (s === "running" ? 0 : s === "pending" ? 1 : 2);
  const rankCmp = rank(a.status) - rank(b.status);
  if (rankCmp !== 0) return rankCmp;
  const aTs = parseTimestampMs(a.startedAt) ?? parseTimestampMs(a.createdAt);
  const bTs = parseTimestampMs(b.startedAt) ?? parseTimestampMs(b.createdAt);
  if (aTs !== null && bTs !== null && aTs !== bTs) return bTs - aTs;
  if (aTs !== null || bTs !== null) return aTs !== null ? -1 : 1;
  return a.id.localeCompare(b.id);
}

export function buildMissionWorkRows({
  runs,
  issues,
}: {
  runs: readonly MissionWorkflowRun[];
  issues: readonly Issue[];
}): MissionWorkOrderResult {
  const sortedRuns = [...runs].sort(compareWorkflowRuns);
  const issueById = new Map<string, Issue>();
  const childrenByParentId = new Map<string, Issue[]>();
  for (const issue of issues) {
    issueById.set(issue.id, issue);
    if (issue.parentId) {
      const list = childrenByParentId.get(issue.parentId);
      if (list) list.push(issue);
      else childrenByParentId.set(issue.parentId, [issue]);
    }
  }
  for (const list of childrenByParentId.values()) list.sort(compareIssueCreatedAt);

  // Pass 1: claim all workflow step issueIds first so step issues are never duplicated as nested children.
  const claimedStepIssueIds = new Set<string>();
  for (const run of sortedRuns) {
    for (const step of run.steps) if (step.issueId) claimedStepIssueIds.add(step.issueId);
  }

  const rows: MissionWorkRow[] = [];
  const emittedIssueIds = new Set<string>();
  let agentCount = 0;
  let toolCount = 0;
  let workflowStepCount = 0;
  let firstSelectableIssueId: string | null = null;

  const getNestableChildren = (parentId: string) =>
    (childrenByParentId.get(parentId) ?? []).filter((c) => !claimedStepIssueIds.has(c.id) && !emittedIssueIds.has(c.id));

  const emitDescendants = (children: readonly Issue[], depth: number, ancestorIds: readonly string[]) => {
    for (const child of children) {
      if (claimedStepIssueIds.has(child.id) || emittedIssueIds.has(child.id)) continue;
      emittedIssueIds.add(child.id);
      const grandChildren = getNestableChildren(child.id);
      if (firstSelectableIssueId === null) firstSelectableIssueId = child.id;
      agentCount += 1;
      rows.push({ kind: "issue", key: `issue:${child.id}`, issue: child, depth, hasChildren: grandChildren.length > 0, ancestorIds });
      if (grandChildren.length > 0) emitDescendants(grandChildren, depth + 1, [...ancestorIds, child.id]);
    }
  };

  // Pass 2: emit workflow runs with agent + tool steps interleaved in execution order.
  sortedRuns.forEach((run, runIndex) => {
    if (sortedRuns.length > 1) rows.push({ kind: "run_header", key: `run:${run.id}`, run, runIndex });
    const orderedSteps = run.steps
      .map((step, defIndex) => {
        const fullIssue = step.issueId ? issueById.get(step.issueId) ?? null : null;
        const execStartMs =
          parseTimestampMs(step.toolProgress?.queuedAt) ?? parseTimestampMs(step.startedAt) ??
          parseTimestampMs(fullIssue?.startedAt) ?? parseTimestampMs(step.toolProgress?.claimedAt);
        const execCompletedMs =
          parseTimestampMs(step.toolProgress?.completedAt) ?? parseTimestampMs(step.toolProgress?.settledAt) ??
          parseTimestampMs(step.completedAt) ?? parseTimestampMs(fullIssue?.completedAt);
        return { step, defIndex, fullIssue, execStartMs, execCompletedMs };
      })
      .sort((a, b) => compareNullableAsc(a.execStartMs, b.execStartMs) || compareNullableAsc(a.execCompletedMs, b.execCompletedMs) || a.defIndex - b.defIndex);

    orderedSteps.forEach(({ step, defIndex, fullIssue }, idx) => {
      const stepNumber = idx + 1;
      workflowStepCount += 1;
      if (step.type === "tool") {
        const selectionKey = step.stepRunId ?? `${run.id}:${step.stepId}`;
        toolCount += 1;
        rows.push({ kind: "tool_step", key: `tool:${run.id}:${selectionKey}:${defIndex}`, run, step, stepNumber, selectionKey });
        return;
      }
      const linkedIssue = fullIssue && !emittedIssueIds.has(fullIssue.id) ? fullIssue : null;
      if (linkedIssue) {
        emittedIssueIds.add(linkedIssue.id);
        if (firstSelectableIssueId === null) firstSelectableIssueId = linkedIssue.id;
      }
      const directChildren = linkedIssue ? getNestableChildren(linkedIssue.id) : [];
      agentCount += 1;
      rows.push({
        kind: "agent_step", key: `agent:${run.id}:${step.stepRunId ?? step.stepId}:${defIndex}`,
        run, step, stepNumber, issue: linkedIssue, issueId: step.issueId,
        depth: 0, hasChildren: directChildren.length > 0, ancestorIds: [],
      });
      if (linkedIssue && directChildren.length > 0) emitDescendants(directChildren, 1, [linkedIssue.id]);
    });
  });

  // Pass 3: emit remaining unclaimed issues root-first with recursive children.
  const unclaimed = issues.filter((issue) => !claimedStepIssueIds.has(issue.id) && !emittedIssueIds.has(issue.id));
  if (unclaimed.length > 0) {
    if (workflowStepCount > 0) rows.push({ kind: "other_header", key: "other-header", label: "Other mission issues", count: unclaimed.length });
    const unclaimedIds = new Set(unclaimed.map((issue) => issue.id));
    emitDescendants(unclaimed.filter((issue) => !issue.parentId || !unclaimedIds.has(issue.parentId)).sort(compareIssueCreatedAt), 0, []);
    const orphans = unclaimed.filter((issue) => !emittedIssueIds.has(issue.id)).sort(compareIssueCreatedAt);
    if (orphans.length > 0) emitDescendants(orphans, 0, []);
  }

  return { rows, totalCount: agentCount + toolCount, agentCount, toolCount, firstSelectableIssueId };
}
