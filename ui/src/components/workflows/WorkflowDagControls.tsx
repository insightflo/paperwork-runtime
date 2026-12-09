import { Link } from "@/lib/router";
import { AlertTriangle, ExternalLink, RotateCcw, User } from "lucide-react";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../../api/missions";
import { createIssueDetailLocationState } from "../../lib/issueDetailBreadcrumb";
import { cn } from "../../lib/utils";
import {
  canZoomInDag,
  canZoomOutDag,
  countAttentionSteps,
  formatDagZoomPercent,
  resolveStepLinks,
  type DagPanOffset,
} from "./dag-navigation";

export interface WorkflowDagControlsProps {
  zoom: number;
  pan: DagPanOffset;
  steps: ReadonlyArray<MissionWorkflowStep>;
  selectedStep: MissionWorkflowStep | null;
  missionId: string;
  agentMap: Record<string, string>;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onReset: () => void;
  onJumpToAttention: () => void;
}

const CONTROL_BTN_CLASS =
  "inline-flex h-7 items-center justify-center rounded-md border border-border bg-card px-2 font-mono text-[11px] font-semibold text-foreground transition-colors hover:border-[var(--pw-cobalt)]/35 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45";

const STEP_LINK_CLASS =
  "inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-[11px] font-medium text-foreground no-underline transition-colors hover:border-[var(--pw-cobalt)]/35 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function WorkflowStepJumpLinks({
  step,
  missionId,
  agentMap,
}: {
  step: MissionWorkflowStep | null;
  missionId: string;
  agentMap: Record<string, string>;
}) {
  const { agentId, agentHref, issueTarget, issueHref } = resolveStepLinks(step);
  if (!agentHref && !issueHref) return null;

  const agentLabel = agentId ? agentMap[agentId] ?? agentId : null;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      role="group"
      aria-label="Selected step links"
    >
      {agentHref ? (
        <Link
          to={agentHref}
          className={STEP_LINK_CLASS}
          title={agentLabel ? `View agent ${agentLabel}` : "View Agent"}
        >
          <User className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>View Agent</span>
        </Link>
      ) : null}
      {issueHref ? (
        <Link
          to={issueHref}
          state={createIssueDetailLocationState("Mission", `/missions/${missionId}`)}
          className={STEP_LINK_CLASS}
          title={issueTarget ? `View work item ${issueTarget}` : "View Work Item"}
        >
          <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>View Work Item</span>
        </Link>
      ) : null}
    </div>
  );
}

export function WorkflowRunSelector({
  runs,
  activeRunId,
  onSelectRun,
}: {
  runs: ReadonlyArray<MissionWorkflowRun>;
  activeRunId: string;
  onSelectRun: (runId: string) => void;
}) {
  if (runs.length <= 1) return null;

  return (
    <div className="flex flex-wrap gap-1 pt-1" role="group" aria-label="Workflow runs">
      {runs.map((candidateRun) => {
        const isActive = candidateRun.id === activeRunId;
        return (
          <button
            key={candidateRun.id}
            type="button"
            aria-pressed={isActive}
            onClick={() => onSelectRun(candidateRun.id)}
            className={cn(
              "rounded-md border px-2 py-1 font-mono text-[10px] font-semibold uppercase transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              isActive
                ? "border-[var(--pw-cobalt)]/35 bg-[var(--pw-cobalt-soft)] text-[var(--pw-cobalt)]"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {candidateRun.workflowName ?? candidateRun.id.slice(0, 8)}
          </button>
        );
      })}
    </div>
  );
}

export function WorkflowDagControls({
  zoom,
  pan,
  steps,
  selectedStep,
  missionId,
  agentMap,
  onZoomIn,
  onZoomOut,
  onReset,
  onJumpToAttention,
}: WorkflowDagControlsProps) {
  const attention = countAttentionSteps(steps);
  const zoomLabel = formatDagZoomPercent(zoom);
  const hasPan = pan.x !== 0 || pan.y !== 0;

  const jumpText =
    attention.failed > 0 && attention.running === 0
      ? "Jump to Failed Step"
      : attention.failed === 0 && attention.running > 0
        ? "Jump to Running Step"
        : "Jump to Failed/Running Step";

  const jumpAriaLabel =
    attention.total > 0
      ? `${jumpText} (${attention.total} available)`
      : "Jump to Failed/Running Step (none available)";

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-border bg-card px-2.5 py-2 text-foreground"
      role="toolbar"
      aria-label="Workflow DAG controls"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="inline-flex items-center gap-1" role="group" aria-label="Zoom controls">
          <button
            type="button"
            onClick={onZoomOut}
            disabled={!canZoomOutDag(zoom)}
            aria-label="Zoom out"
            className={cn(CONTROL_BTN_CLASS, "w-7 px-0")}
          >
            -
          </button>
          <span
            data-testid="dag-zoom-readout"
            aria-live="polite"
            className="min-w-[3.25rem] text-center font-mono text-[11px] font-semibold tabular-nums text-foreground"
          >
            {zoomLabel}
          </span>
          <button
            type="button"
            onClick={onZoomIn}
            disabled={!canZoomInDag(zoom)}
            aria-label="Zoom in"
            className={cn(CONTROL_BTN_CLASS, "w-7 px-0")}
          >
            +
          </button>
          <button
            type="button"
            onClick={onReset}
            aria-label="Reset zoom and pan to 100%"
            className={cn(CONTROL_BTN_CLASS, "gap-1 tabular-nums")}
            title={hasPan ? "Reset zoom to 100% and recenter pan" : "Reset zoom to 100%"}
          >
            <RotateCcw className="size-3 shrink-0" aria-hidden="true" />
            <span>100%</span>
          </button>
        </div>

        <button
          type="button"
          onClick={onJumpToAttention}
          disabled={attention.total === 0}
          aria-label={jumpAriaLabel}
          data-testid="dag-jump-attention"
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45",
            attention.failed > 0
              ? "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15"
              : attention.running > 0
                ? "border-[var(--pw-cobalt)]/35 bg-[var(--pw-cobalt-soft)] text-[var(--pw-cobalt)] hover:bg-[var(--pw-cobalt)]/15"
                : "border-border bg-muted/40 text-muted-foreground",
          )}
        >
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{jumpText}</span>
          {attention.total > 0 ? (
            <span className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums">
              {attention.total}
            </span>
          ) : null}
        </button>
      </div>

      <WorkflowStepJumpLinks step={selectedStep} missionId={missionId} agentMap={agentMap} />
    </div>
  );
}
