import { useMemo, useState } from "react";
import { RotateCcw, Wrench } from "lucide-react";
import type { MissionWorkflowRun, MissionWorkflowStep, MissionWorkflowToolStepPhase } from "../../api/mission-workflow-types";
import { cn } from "../../lib/utils";

export interface MissionToolStepPhaseMeta {
  label: string;
  dotClass: string;
  pillClass: string;
}

export const TOOL_STEP_PHASE_META: Record<MissionWorkflowToolStepPhase, MissionToolStepPhaseMeta> = {
  pending: { label: "대기", dotClass: "bg-muted-foreground/60", pillClass: "border-border bg-muted text-muted-foreground" },
  queued: { label: "대기열", dotClass: "bg-amber-500", pillClass: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300" },
  claimed: { label: "할당됨", dotClass: "bg-blue-500", pillClass: "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:border-blue-400/30 dark:bg-blue-400/15 dark:text-blue-300" },
  running: { label: "실행 중", dotClass: "bg-cyan-500", pillClass: "border-cyan-500/25 bg-cyan-500/10 text-cyan-700 dark:border-cyan-400/30 dark:bg-cyan-400/15 dark:text-cyan-300" },
  completed: { label: "완료", dotClass: "bg-emerald-500", pillClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/15 dark:text-emerald-300" },
  failed: { label: "실패", dotClass: "bg-destructive", pillClass: "border-destructive/30 bg-destructive/10 text-destructive" },
  skipped: { label: "건너뜀", dotClass: "bg-muted-foreground/50", pillClass: "border-border bg-muted text-muted-foreground" },
};

const ACTIVE_PHASES = new Set<MissionWorkflowToolStepPhase>(["queued", "claimed", "running"]);

export function getToolStepSelectionKey(runId: string, step: Pick<MissionWorkflowStep, "stepId" | "stepRunId">): string {
  return step.stepRunId ?? `${runId}:${step.stepId}`;
}

export function resolveToolStepPhase(step: MissionWorkflowStep): MissionWorkflowToolStepPhase {
  return step.toolProgress?.phase ?? step.status;
}

export function formatToolStepDuration(step: MissionWorkflowStep): string | null {
  const progress = step.toolProgress;
  const startRaw = step.startedAt ?? progress?.claimedAt ?? progress?.queuedAt;
  if (!startRaw) return null;
  const startMs = Date.parse(startRaw);
  if (!Number.isFinite(startMs)) return null;

  const endRaw = progress?.completedAt ?? progress?.settledAt ?? step.completedAt;
  const phase = resolveToolStepPhase(step);
  const endMs = endRaw ? Date.parse(endRaw) : ACTIVE_PHASES.has(phase) ? Date.now() : Number.NaN;
  if (!Number.isFinite(endMs)) return null;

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

function runSortTimestamp(run: MissionWorkflowRun): number {
  const ts = Date.parse(run.startedAt ?? run.createdAt);
  return Number.isFinite(ts) ? ts : 0;
}

export interface MissionToolStepListProps {
  workflowRuns?: MissionWorkflowRun[];
  selectedToolStepKey: string | null;
  onSelectToolStep: (key: string) => void;
}

export function MissionToolStepList({ workflowRuns, selectedToolStepKey, onSelectToolStep }: MissionToolStepListProps) {
  const [manualRunId, setManualRunId] = useState<string | null>(null);

  const toolRuns = useMemo(
    () =>
      (workflowRuns ?? [])
        .filter((run) => run.steps.some((step) => step.type === "tool"))
        .sort((a, b) => {
          if (a.status === "running" && b.status !== "running") return -1;
          if (b.status === "running" && a.status !== "running") return 1;
          return runSortTimestamp(b) - runSortTimestamp(a);
        }),
    [workflowRuns],
  );

  const activeRun = useMemo(() => {
    if (toolRuns.length === 0) return null;
    if (manualRunId) {
      const manual = toolRuns.find((run) => run.id === manualRunId);
      if (manual) return manual;
    }
    if (selectedToolStepKey) {
      const matched = toolRuns.find((run) =>
        run.steps.some((step) => step.type === "tool" && getToolStepSelectionKey(run.id, step) === selectedToolStepKey),
      );
      if (matched) return matched;
    }
    return toolRuns[0];
  }, [manualRunId, selectedToolStepKey, toolRuns]);

  if (!activeRun) return null;

  const toolSteps = activeRun.steps.filter((step) => step.type === "tool");
  const hasFailure =
    activeRun.status === "failed" ||
    activeRun.status === "cancelled" ||
    (activeRun.progress?.failedSteps ?? 0) > 0 ||
    toolSteps.some((step) => resolveToolStepPhase(step) === "failed");
  const completedCount = toolSteps.filter((step) => {
    const phase = resolveToolStepPhase(step);
    return phase === "completed" || (!hasFailure && phase === "skipped");
  }).length;
  const activeCount = toolSteps.filter((step) => ACTIVE_PHASES.has(resolveToolStepPhase(step))).length;

  return (
    <section className="tactile-card overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Wrench className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h3 className="text-balance text-xs font-semibold text-foreground">Tool steps</h3>
          <span className="rounded-full border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
            {completedCount}/{toolSteps.length}
          </span>
        </div>
        {activeCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-cyan-500/25 bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium tabular-nums text-cyan-700 dark:border-cyan-400/30 dark:bg-cyan-400/15 dark:text-cyan-300">
            <span className="size-1.5 rounded-full bg-cyan-500" aria-hidden="true" />
            실행 중 {activeCount}
          </span>
        )}
      </div>

      {toolRuns.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-3 py-1.5">
          {toolRuns.map((run, index) => {
            const isActiveRun = run.id === activeRun.id;
            const runLabel = run.workflowName?.trim() || `Run ${index + 1}`;
            return (
              <button
                key={run.id}
                type="button"
                aria-pressed={isActiveRun}
                onClick={() => setManualRunId(run.id)}
                className={cn(
                  "max-w-[14rem] truncate rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isActiveRun
                    ? "border-primary/40 bg-primary/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
                title={`${runLabel} (${run.id.slice(0, 8)})`}
              >
                {runLabel}
                <span className="ml-1 font-mono text-[10px] opacity-75">#{run.id.slice(0, 6)}</span>
              </button>
            );
          })}
        </div>
      )}

      <div
        tabIndex={0}
        role="region"
        aria-label="Tool steps list"
        className="max-h-[min(18rem,32dvh)] divide-y divide-border/70 overflow-y-auto overflow-x-hidden overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {toolSteps.map((step) => {
          const key = getToolStepSelectionKey(activeRun.id, step);
          const isSelected = selectedToolStepKey === key;
          const phase = resolveToolStepPhase(step);
          const phaseMeta = TOOL_STEP_PHASE_META[phase];
          const toolName = step.toolProgress?.toolName ?? step.toolNames[0] ?? null;
          const duration = formatToolStepDuration(step);
          const retryCount = step.toolProgress?.retryCount ?? 0;

          return (
            <button
              key={key}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectToolStep(key)}
              className={cn(
                "flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isSelected ? "border-l-2 border-l-primary bg-accent/60" : "hover:bg-muted/40",
              )}
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className={cn("size-2 shrink-0 rounded-full", phaseMeta.dotClass)} aria-hidden="true" />
                <Wrench className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">{step.name}</span>
                {toolName && (
                  <span className="max-w-[7.5rem] shrink-0 truncate rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:max-w-[9rem]">
                    {toolName}
                  </span>
                )}
              </span>

              <span className="flex shrink-0 items-center gap-1.5">
                {retryCount > 0 && (
                  <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300">
                    <RotateCcw className="size-2.5" aria-hidden="true" />
                    {retryCount}
                  </span>
                )}
                {duration && (
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{duration}</span>
                )}
                <span className={cn("inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] font-medium leading-none", phaseMeta.pillClass)}>
                  {phaseMeta.label}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
