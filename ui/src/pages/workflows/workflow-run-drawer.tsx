import { Fragment, useEffect, useState, type CSSProperties, type JSX } from "react";
import { buildIssueHref } from "./routes.js";
import { MissionRunLink, currentBrowserPathname } from "./shared-controls.js";
import { formatDateTime } from "./workflow-page-api.js";
import {
  buttonDisabledStyle,
  buttonStyle,
  dangerButtonStyle,
  graphPolicyBadgeStyle,
  mutedTextStyle,
  paginationBarStyle,
  paginationInfoStyle,
  primaryButtonStyle,
  statusBadgeStyle,
} from "./workflow-page-styles.js";
import type { WorkflowOverviewData, WorkflowRunSummary } from "./workflow-page-types.js";
import { WorkflowRunDetailPanel } from "./workflow-run-detail-panel.js";
import { formatTriggerSource } from "./workflow-run-tables.js";

export type WorkflowRunDrawerMode = "closed" | "active" | "recent";

const workflowRunTimelineDotStyle = (status: string): CSSProperties => {
  const normalized = status.trim().toLowerCase();
  const color = normalized === "failed" || normalized === "aborted" || normalized === "error"
    ? "var(--pw-token-danger)"
    : normalized === "running" || normalized === "in_progress"
      ? "var(--pw-token-accent)"
      : normalized === "completed" || normalized === "succeeded" || normalized === "success" || normalized === "done"
        ? "var(--pw-token-success)"
        : "var(--pw-token-text-muted)";
  return {
    width: "9px",
    height: "9px",
    borderRadius: "999px",
    background: color,
    boxShadow: `0 0 0 3px color-mix(in srgb, ${color} 16%, transparent)`,
  };
};

export const workflowRunDrawerActionsStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: "6px",
  flexWrap: "wrap",
};

export const workflowRunOverlayBannerStyle: CSSProperties = {
  gridColumn: "1 / -1",
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "10px",
  minWidth: 0,
  padding: "8px 9px",
  borderTop: "1px solid color-mix(in srgb, var(--pw-token-accent) 24%, var(--pw-token-border))",
  background: "color-mix(in srgb, var(--pw-token-accent) 7%, var(--pw-token-bg-surface))",
};

function WorkflowRunTimeline({
  runs,
  mode,
  companyId,
  highlightedRunId,
  inspectedRunId,
  onRefreshOverview,
  onAbortRun,
  onInspectRun,
}: {
  runs: WorkflowRunSummary[];
  mode: Exclude<WorkflowRunDrawerMode, "closed">;
  companyId: string;
  highlightedRunId: string | null;
  inspectedRunId: string | null;
  onRefreshOverview: () => Promise<void>;
  onAbortRun?: (runId: string) => void;
  onInspectRun: (runId: string) => void;
}): JSX.Element {
  const pageSize = 8;
  const [page, setPage] = useState(1);
  const [expandedRunIds, setExpandedRunIds] = useState<Set<string>>(() => new Set());
  const totalPages = Math.max(1, Math.ceil(runs.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pageStart = (currentPage - 1) * pageSize;
  const visibleRuns = runs.slice(pageStart, pageStart + pageSize);

  useEffect(() => {
    setPage(1);
  }, [runs.length, mode]);

  if (!Array.isArray(runs) || runs.length === 0) {
    return <p style={{ ...mutedTextStyle, padding: "8px 10px" }}>{mode === "active" ? "No active runs." : "No recent runs."}</p>;
  }

  return (
    <div className="grid min-h-0 gap-2 p-2.5">
      {visibleRuns.map((run, runIndex) => {
        const isExpanded = expandedRunIds.has(run.id);
        const isHighlighted = highlightedRunId === run.id;
        const isInspected = inspectedRunId === run.id;
        const runKey = `${run.id || run.runLabel || run.workflowName}:${pageStart + runIndex}`;
        const runLabel = run.runLabel?.trim() || run.id.slice(0, 8);
        return (
          <Fragment key={runKey}>
            <div
              key={`${runKey}:summary`}
              data-workflow-run-row={run.id}
              className={`grid min-h-12 grid-cols-1 gap-2 rounded-lg border p-2.5 md:grid-cols-[14px_minmax(170px,1.2fr)_minmax(110px,0.7fr)_minmax(150px,1fr)_auto] md:items-center md:gap-2.5 md:p-2 ${
                isInspected
                  ? "border-[var(--pw-token-accent)]/50 bg-[var(--pw-token-accent-soft)]"
                  : "border-border bg-background"
              }`}
            >
              <span key="dot" style={workflowRunTimelineDotStyle(run.status)} aria-hidden="true" />
              <div key="main" className="grid min-w-0 gap-0.5">
                <strong className="truncate text-xs text-foreground">{runLabel}</strong>
                <span className="truncate text-[11px] text-muted-foreground">
                  {formatTriggerSource(run.triggerSource)} · {run.workflowName}
                </span>
              </div>
              <div key="status" className="flex flex-wrap items-center gap-1.5">
                <span style={{ ...statusBadgeStyle(run.status), fontSize: "10px" }}>{run.status}</span>
                {isHighlighted ? <span style={{ ...statusBadgeStyle("running"), fontSize: "10px" }}>new</span> : null}
                {isInspected ? <span style={{ ...graphPolicyBadgeStyle, color: "var(--pw-token-accent-text)" }}>overlay</span> : null}
              </div>
              <div key="time" className="grid min-w-0 gap-0.5 tabular-nums">
                <span className="truncate text-[11px] text-muted-foreground">
                  Started {formatDateTime(run.startedAt)}
                </span>
                <span className="truncate text-[11px] text-muted-foreground">
                  {run.completedAt ? `Completed ${formatDateTime(run.completedAt)}` : run.parentIssueIdentifier || run.parentIssueId || "in progress"}
                </span>
              </div>
              <div key="actions" className="flex flex-wrap items-center justify-start gap-1.5 md:justify-end">
                <MissionRunLink missionId={run.missionId} />
                {run.parentIssueId ? (
                  <a
                    href={buildIssueHref({
                      issueId: run.parentIssueId,
                      issueIdentifier: run.parentIssueIdentifier,
                      currentPathname: currentBrowserPathname(),
                    })}
                    className="text-xs text-[var(--pw-token-accent-text)] no-underline hover:underline"
                    title={run.parentIssueId}
                  >
                    {run.parentIssueIdentifier || run.parentIssueId.slice(0, 8)}
                  </a>
                ) : null}
                <button type="button" style={isInspected ? primaryButtonStyle : buttonStyle} onClick={() => onInspectRun(run.id)}>
                  Inspect
                </button>
                <button
                  type="button"
                  style={buttonStyle}
                  onClick={() => {
                    setExpandedRunIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(run.id)) next.delete(run.id);
                      else next.add(run.id);
                      return next;
                    });
                  }}
                >
                  {isExpanded ? "Hide Steps" : "View Steps"}
                </button>
                {mode === "active" && onAbortRun ? (
                  <button type="button" style={dangerButtonStyle} onClick={() => onAbortRun(run.id)}>Abort</button>
                ) : null}
              </div>
            </div>
            {isExpanded ? (
              <div
                key={`${runKey}:detail`}
                className="rounded-lg border border-dashed border-[var(--pw-token-accent)]/40 bg-[var(--pw-token-accent-soft)] p-2"
              >
                <WorkflowRunDetailPanel
                  companyId={companyId}
                  runId={run.id}
                  onRefreshOverview={onRefreshOverview}
                />
              </div>
            ) : null}
          </Fragment>
        );
      })}
      {totalPages > 1 ? (
        <div key="run-timeline-pagination" style={paginationBarStyle}>
          <span key="page-info" style={paginationInfoStyle} className="tabular-nums">
            {pageStart + 1}-{Math.min(pageStart + pageSize, runs.length)} / {runs.length}
          </span>
          <div key="page-actions" className="flex gap-2">
            <button type="button" style={currentPage <= 1 ? { ...buttonStyle, ...buttonDisabledStyle } : buttonStyle} disabled={currentPage <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>Prev</button>
            <button type="button" style={currentPage >= totalPages ? { ...buttonStyle, ...buttonDisabledStyle } : buttonStyle} disabled={currentPage >= totalPages} onClick={() => setPage((value) => Math.min(totalPages, value + 1))}>Next</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function WorkflowRunDrawer({
  mode,
  onModeChange,
  workflowName,
  activeRuns,
  recentRuns,
  companyId,
  highlightedRunId,
  inspectedRunId,
  onRefreshOverview,
  onAbortRun,
  onInspectRun,
}: {
  mode: WorkflowRunDrawerMode;
  onModeChange: (mode: WorkflowRunDrawerMode) => void;
  workflowName: string;
  activeRuns: WorkflowOverviewData["activeRuns"];
  recentRuns: WorkflowOverviewData["recentRuns"];
  companyId: string;
  highlightedRunId: string | null;
  inspectedRunId: string | null;
  onRefreshOverview: () => Promise<void>;
  onAbortRun: (runId: string) => void;
  onInspectRun: (runId: string) => void;
}): JSX.Element {
  const failedRecentRuns = recentRuns.filter((run) => run.status.trim().toLowerCase() === "failed").length;
  const drawerTitle = mode === "active"
    ? `Active Runs for ${workflowName}`
    : mode === "recent"
      ? `Recent Runs for ${workflowName}`
      : `Runs for ${workflowName}`;
  const activeButtonStyle = mode === "active" ? primaryButtonStyle : buttonStyle;
  const recentButtonStyle = mode === "recent" ? primaryButtonStyle : buttonStyle;

  return (
    <section
      key="workflow-run-drawer"
      aria-label={drawerTitle}
      data-testid="workflow-run-drawer"
      className={
        mode === "closed"
          ? "grid min-h-[46px] grid-rows-[auto] border-t border-border bg-card/90 pb-[env(safe-area-inset-bottom)]"
          : "grid min-h-[260px] max-h-[75dvh] grid-rows-[auto_minmax(0,1fr)] border-t border-border bg-card/90 pb-[env(safe-area-inset-bottom)] md:min-h-[430px] md:max-h-[min(560px,75dvh)]"
      }
    >
      <div
        key="run-drawer-summary"
        className={`flex min-w-0 flex-wrap items-center justify-between gap-2.5 px-2.5 py-2 ${
          mode === "closed" ? "" : "border-b border-border"
        }`}
      >
        <div key="summary-main" className="flex min-w-0 flex-wrap items-center gap-2">
          <strong className="max-w-full truncate text-balance text-[13px] text-foreground md:max-w-[320px]">
            {drawerTitle}
          </strong>
          <span style={graphPolicyBadgeStyle}>scoped</span>
          <span style={graphPolicyBadgeStyle} className="tabular-nums">{activeRuns.length} active</span>
          <span style={graphPolicyBadgeStyle} className="tabular-nums">{recentRuns.length} recent</span>
          {failedRecentRuns > 0 ? <span style={{ ...graphPolicyBadgeStyle, color: "var(--pw-token-danger-text)" }} className="tabular-nums">{failedRecentRuns} failed</span> : null}
        </div>
        <div key="summary-actions" style={workflowRunDrawerActionsStyle}>
          <button type="button" style={activeButtonStyle} onClick={() => onModeChange(mode === "active" ? "closed" : "active")}>
            Runs
          </button>
          <button type="button" style={recentButtonStyle} onClick={() => onModeChange(mode === "recent" ? "closed" : "recent")}>
            History
          </button>
          {mode !== "closed" ? (
            <button type="button" style={buttonStyle} className="min-h-11 min-w-11 md:min-h-9" onClick={() => onModeChange("closed")}>
              Collapse
            </button>
          ) : (
            <Fragment key="collapse-placeholder" />
          )}
        </div>
      </div>
      {mode === "closed" ? (
        <Fragment key="run-drawer-body-placeholder" />
      ) : (
        <div key="run-drawer-body" className="min-h-0 overflow-auto overscroll-contain">
          <WorkflowRunTimeline
            runs={mode === "active" ? activeRuns : recentRuns}
            mode={mode}
            companyId={companyId}
            highlightedRunId={highlightedRunId}
            inspectedRunId={inspectedRunId}
            onRefreshOverview={onRefreshOverview}
            onAbortRun={mode === "active" ? onAbortRun : undefined}
            onInspectRun={onInspectRun}
          />
        </div>
      )}
    </section>
  );
}
