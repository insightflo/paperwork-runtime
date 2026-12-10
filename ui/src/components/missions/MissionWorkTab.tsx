import { useCallback, useEffect, useMemo, useState } from "react";
import { GitBranch, ListTree } from "lucide-react";
import type { Issue } from "@paperwork/shared";
import type { LiveRunForIssue } from "../../api/heartbeats";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../../api/mission-workflow-types";
import { MissionIssueInspector } from "../MissionIssueInspector";
import { MissionIssueRow, useMissionIssueData } from "../MissionIssueTree";
import { MissionToolStepInspector } from "./MissionToolStepInspector";
import { getToolStepSelectionKey, resolveToolStepPhase } from "./MissionToolStepList";
import { buildMissionWorkRows, type MissionWorkRow } from "./mission-work-order";
import { MissionWorkStepRow } from "./MissionWorkStepRow";

export { getToolStepSelectionKey } from "./MissionToolStepList";

export interface MissionWorkTabProps {
  missionId: string;
  workflowRuns?: MissionWorkflowRun[];
  selectedIssueId: string | null;
  onSelectIssue: (issueId: string | null) => void;
  selectedToolStepKey: string | null;
  onSelectToolStep: (key: string | null) => void;
}

const EMPTY_ISSUES: Issue[] = [];
const EMPTY_LIVE_RUNS = new Map<string, LiveRunForIssue[]>();
const RUN_STATUS_LABELS: Record<MissionWorkflowRun["status"], string> = {
  pending: "대기", running: "실행 중", completed: "완료", failed: "실패", cancelled: "취소됨",
};

function findSelectedToolStep(
  workflowRuns: MissionWorkflowRun[],
  selectedToolStepKey: string | null,
): { run: MissionWorkflowRun; step: MissionWorkflowStep } | null {
  if (!selectedToolStepKey || workflowRuns.length === 0) return null;
  for (const run of workflowRuns) {
    for (const step of run.steps) {
      if (step.type === "tool" && getToolStepSelectionKey(run.id, step) === selectedToolStepKey) return { run, step };
    }
  }
  return null;
}

function countRunningRows(rows: readonly MissionWorkRow[], liveRunsByIssueId: Map<string, LiveRunForIssue[]>): number {
  let count = 0;
  for (const row of rows) {
    if (row.kind === "tool_step") {
      const phase = resolveToolStepPhase(row.step);
      if (phase === "queued" || phase === "claimed" || phase === "running") count += 1;
    } else if (row.kind === "agent_step") {
      const hasLive = row.issue ? (liveRunsByIssueId.get(row.issue.id)?.length ?? 0) > 0 : false;
      if (row.step.status === "running" || row.issue?.status === "in_progress" || hasLive) count += 1;
    } else if (row.kind === "issue") {
      const hasLive = (liveRunsByIssueId.get(row.issue.id)?.length ?? 0) > 0;
      if (row.issue.status === "in_progress" || hasLive) count += 1;
    }
  }
  return count;
}

export function MissionWorkTab({
  missionId, workflowRuns, selectedIssueId, onSelectIssue, selectedToolStepKey, onSelectToolStep,
}: MissionWorkTabProps) {
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const issueData = useMissionIssueData(missionId);
  const issues = issueData.issues ?? EMPTY_ISSUES;
  const liveRunsByIssueId = issueData.liveRunsByIssueId ?? EMPTY_LIVE_RUNS;
  const isLoading = issueData.isLoading;
  const error = issueData.error;

  const safeWorkflowRuns = useMemo(() => (Array.isArray(workflowRuns) ? workflowRuns : []), [workflowRuns]);
  const selectedToolStep = useMemo(() => findSelectedToolStep(safeWorkflowRuns, selectedToolStepKey), [selectedToolStepKey, safeWorkflowRuns]);
  const workOrder = useMemo(() => buildMissionWorkRows({ runs: safeWorkflowRuns, issues }), [issues, safeWorkflowRuns]);
  const runningCount = useMemo(() => countRunningRows(workOrder.rows, liveRunsByIssueId), [liveRunsByIssueId, workOrder.rows]);

  useEffect(() => {
    if (isLoading || selectedToolStepKey || !workOrder.firstSelectableIssueId) return;
    if (selectedIssueId && issues.some((issue) => issue.id === selectedIssueId)) return;
    onSelectIssue(workOrder.firstSelectableIssueId);
  }, [isLoading, issues, onSelectIssue, selectedIssueId, selectedToolStepKey, workOrder.firstSelectableIssueId]);

  const handleSelectIssue = useCallback(
    (issueId: string) => {
      if (selectedToolStepKey !== null) onSelectToolStep(null);
      onSelectIssue(issueId);
    },
    [onSelectIssue, onSelectToolStep, selectedToolStepKey],
  );

  const toggleCollapse = useCallback((issueId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(issueId)) next.delete(issueId);
      else next.add(issueId);
      return next;
    });
  }, []);

  const activeIssueId = selectedToolStep ? null : selectedIssueId;
  const visibleRows = useMemo(
    () => workOrder.rows.filter((row) => row.kind !== "issue" || !row.ancestorIds.some((id) => collapsedIds.has(id))),
    [collapsedIds, workOrder.rows],
  );

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(320px,1fr)_minmax(420px,1.3fr)]">
      <section className="tactile-card min-w-0 overflow-hidden rounded-lg border border-border bg-card tabular-nums">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <ListTree className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <h3 className="text-balance text-xs font-semibold uppercase text-muted-foreground">Mission work items</h3>
            <span className="rounded-full border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              전체 {workOrder.totalCount} · 에이전트 {workOrder.agentCount} · 도구 {workOrder.toolCount}
            </span>
          </div>
          {runningCount > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-cyan-500/25 bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan-700 dark:border-cyan-400/30 dark:bg-cyan-400/15 dark:text-cyan-300">
              <span className="size-1.5 rounded-full bg-cyan-500" aria-hidden="true" />
              실행 중 {runningCount}
            </span>
          )}
        </div>

        {error && (
          <p role="alert" className="border-b border-border bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {error instanceof Error ? error.message : "Failed to load work items"}
          </p>
        )}

        {isLoading && visibleRows.length === 0 ? (
          <div className="space-y-1.5 p-3">
            {[0, 12, 24].map((indent) => (
              <div key={`work-skeleton-${indent}`} className="h-7 animate-pulse rounded-md bg-muted" style={{ marginLeft: `${indent}px`, width: `calc(100% - ${indent}px)` }} />
            ))}
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
            <div className="mb-3 flex size-10 items-center justify-center rounded-lg border border-border bg-muted/40">
              <ListTree className="size-5 text-muted-foreground" aria-hidden="true" />
            </div>
            <p className="text-pretty text-sm font-medium text-foreground">No work items linked to this mission.</p>
            <p className="mt-1 text-pretty text-xs text-muted-foreground">
              Work items will appear here once they are associated with this mission.
            </p>
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-label="Mission work items list"
            className="max-h-[min(28rem,44dvh)] overflow-y-auto overflow-x-hidden overscroll-contain divide-y divide-border/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {visibleRows.map((row) => {
              if (row.kind === "run_header") {
                const runLabel = row.run.workflowName?.trim() || `Run ${row.runIndex + 1}`;
                return (
                  <div key={row.key} className="flex items-center justify-between gap-2 bg-muted/30 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                      <span className="truncate text-foreground">{runLabel}</span>
                      <span className="font-mono text-[10px] opacity-75">#{row.run.id.slice(0, 6)}</span>
                    </span>
                    <span className="shrink-0 rounded-full border border-border bg-background px-1.5 py-0.5 text-[10px]">
                      {RUN_STATUS_LABELS[row.run.status] ?? row.run.status}
                    </span>
                  </div>
                );
              }
              if (row.kind === "other_header") {
                return (
                  <div key={row.key} className="flex items-center justify-between gap-2 bg-muted/30 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                    <span>{row.label}</span>
                    <span className="rounded-full border border-border bg-background px-1.5 py-0.5 text-[10px]">{row.count}</span>
                  </div>
                );
              }
              if (row.kind === "tool_step") {
                return (
                  <MissionWorkStepRow
                    key={row.key} kind="tool" step={row.step} stepNumber={row.stepNumber}
                    selected={selectedToolStepKey === row.selectionKey} onSelect={() => onSelectToolStep(row.selectionKey)}
                  />
                );
              }
              if (row.kind === "agent_step") {
                if (row.issue) {
                  return (
                    <MissionIssueRow
                      key={row.key} issue={row.issue} depth={row.depth} hasChildren={row.hasChildren}
                      isCollapsed={collapsedIds.has(row.issue.id)} onToggleCollapse={() => toggleCollapse(row.issue!.id)}
                      selected={activeIssueId === row.issue.id} onSelect={handleSelectIssue}
                      liveRun={liveRunsByIssueId.get(row.issue.id)} stepIndex={row.stepNumber}
                    />
                  );
                }
                return (
                  <MissionWorkStepRow
                    key={row.key} kind="agent_fallback" step={row.step} stepNumber={row.stepNumber}
                    selected={Boolean(row.issueId && activeIssueId === row.issueId)}
                    onSelect={row.issueId ? () => handleSelectIssue(row.issueId!) : undefined}
                  />
                );
              }
              return (
                <MissionIssueRow
                  key={row.key} issue={row.issue} depth={row.depth} hasChildren={row.hasChildren}
                  isCollapsed={collapsedIds.has(row.issue.id)} onToggleCollapse={() => toggleCollapse(row.issue.id)}
                  selected={activeIssueId === row.issue.id} onSelect={handleSelectIssue}
                  liveRun={liveRunsByIssueId.get(row.issue.id)}
                />
              );
            })}
          </div>
        )}
      </section>
      <div className="min-w-0 space-y-2">
        <p className="text-[11px] font-semibold uppercase text-muted-foreground">Selected work item</p>
        {selectedToolStep ? (
          <MissionToolStepInspector step={selectedToolStep.step} workflowRun={selectedToolStep.run} />
        ) : (
          <MissionIssueInspector issueId={selectedIssueId} />
        )}
      </div>
    </div>
  );
}
