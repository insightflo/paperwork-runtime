import { AlertCircle, Clock, RotateCcw, User, Wrench } from "lucide-react";
import type { MissionWorkflowStep } from "../../api/mission-workflow-types";
import { cn } from "../../lib/utils";
import { formatStepDuration } from "./mission-work-order";
import { resolveToolStepPhase, TOOL_STEP_PHASE_META } from "./MissionToolStepList";

const AGENT_STATUS_META: Record<string, { label: string; dotClass: string; pillClass: string }> = {
  pending: { label: "대기", dotClass: "bg-muted-foreground/60", pillClass: "border-border bg-muted text-muted-foreground" },
  todo: { label: "대기", dotClass: "bg-muted-foreground/60", pillClass: "border-border bg-muted text-muted-foreground" },
  backlog: { label: "대기열", dotClass: "bg-muted-foreground/60", pillClass: "border-border bg-muted text-muted-foreground" },
  running: { label: "실행 중", dotClass: "bg-blue-500", pillClass: "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:border-blue-400/30 dark:bg-blue-400/15 dark:text-blue-300" },
  in_progress: { label: "진행 중", dotClass: "bg-blue-500", pillClass: "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:border-blue-400/30 dark:bg-blue-400/15 dark:text-blue-300" },
  in_review: { label: "검증 중", dotClass: "bg-amber-500", pillClass: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300" },
  completed: { label: "완료", dotClass: "bg-emerald-500", pillClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/15 dark:text-emerald-300" },
  done: { label: "완료", dotClass: "bg-emerald-500", pillClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/15 dark:text-emerald-300" },
  failed: { label: "실패", dotClass: "bg-destructive", pillClass: "border-destructive/30 bg-destructive/10 text-destructive" },
  blocked: { label: "차단됨", dotClass: "bg-destructive", pillClass: "border-destructive/30 bg-destructive/10 text-destructive" },
  skipped: { label: "건너뜀", dotClass: "bg-muted-foreground/50", pillClass: "border-border bg-muted text-muted-foreground" },
  cancelled: { label: "취소됨", dotClass: "bg-muted-foreground/50", pillClass: "border-border bg-muted text-muted-foreground" },
};

export interface MissionWorkStepRowProps {
  kind: "tool" | "agent_fallback";
  step: MissionWorkflowStep;
  stepNumber: number;
  selected: boolean;
  onSelect?: () => void;
}

export function MissionWorkStepRow({ kind, step, stepNumber, selected, onSelect }: MissionWorkStepRowProps) {
  if (kind === "tool") {
    const phase = resolveToolStepPhase(step);
    const phaseMeta = TOOL_STEP_PHASE_META[phase];
    const progress = step.toolProgress;
    const toolName = progress?.toolName ?? step.toolNames[0] ?? null;
    const retryCount = progress?.retryCount ?? 0;
    const duration = formatStepDuration(
      step.startedAt ?? progress?.claimedAt ?? progress?.queuedAt,
      progress?.completedAt ?? progress?.settledAt ?? step.completedAt,
    );

    return (
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={cn(
          "flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected ? "border-l-2 border-l-primary bg-accent/60" : "hover:bg-muted/40",
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="w-6 shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">#{stepNumber}</span>
          <span className={cn("size-2 shrink-0 rounded-full", phaseMeta.dotClass)} aria-hidden="true" />
          <span className="inline-flex shrink-0 items-center gap-1 rounded border border-cyan-500/25 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-700 dark:border-cyan-400/30 dark:bg-cyan-400/15 dark:text-cyan-300">
            <Wrench className="size-3 shrink-0" aria-hidden="true" />
            도구
          </span>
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
              <RotateCcw className="size-2.5 shrink-0" aria-hidden="true" />
              Retry {retryCount}
            </span>
          )}
          {duration && <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{duration}</span>}
          <span className={cn("inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] font-medium leading-none", phaseMeta.pillClass)}>
            {phaseMeta.label}
          </span>
        </span>
      </button>
    );
  }

  const hasLinkedIssue = Boolean(step.issueId);
  const displayTitle = hasLinkedIssue ? step.issue?.title ?? step.name : step.name;
  const displayStatus = hasLinkedIssue ? step.issue?.status ?? step.status : step.status;
  const statusMeta = AGENT_STATUS_META[displayStatus] ?? AGENT_STATUS_META.pending;
  const duration = formatStepDuration(step.startedAt, step.completedAt);
  const StatusLeadIcon = displayStatus === "failed" || displayStatus === "blocked" ? AlertCircle : hasLinkedIssue ? User : Clock;

  const content = (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="w-6 shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">#{stepNumber}</span>
        <span className={cn("size-2 shrink-0 rounded-full", statusMeta.dotClass)} aria-hidden="true" />
        <StatusLeadIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className={cn("min-w-0 flex-1 truncate", hasLinkedIssue ? "font-medium text-foreground" : "text-muted-foreground")}>
          {displayTitle}
        </span>
        {hasLinkedIssue && step.issue?.identifier && (
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{step.issue.identifier}</span>
        )}
      </span>

      <span className="flex shrink-0 items-center gap-1.5">
        {duration && <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{duration}</span>}
        <span className={cn("inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] font-medium leading-none", statusMeta.pillClass)}>
          {statusMeta.label}
        </span>
      </span>
    </>
  );

  if (hasLinkedIssue && onSelect) {
    return (
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={cn(
          "flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected ? "border-l-2 border-l-primary bg-accent/60" : "hover:bg-muted/40",
        )}
      >
        {content}
      </button>
    );
  }

  return (
    <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 bg-muted/15 px-3 py-2 text-left text-sm">
      {content}
    </div>
  );
}
