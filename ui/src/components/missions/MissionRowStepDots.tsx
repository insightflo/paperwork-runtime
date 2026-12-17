import { Link } from "@/lib/router";
import type { MissionListItem, MissionStatus, MissionWorkflowStep } from "../../api/missions";
import { BUCKET_LABELS, type MissionRadarBucket } from "./MissionFleetRadar";
import { BUCKET_DOT_CLASS, ROW_GRID, STEP_DOT, formatCompactTime } from "./missions-page-utils";

export interface MissionRowTypography {
  stepCount: string;
  shortKey: string;
  titleLink: string;
  workflowTag: string;
  reason: string;
  updatedAt: string;
}

/** Compact step-progress dots (●●●◐○○) for scannable 44px rows. */
export function RowStepDots({
  bucket,
  status,
  steps,
  stepCountClassName,
}: {
  bucket: MissionRadarBucket;
  status: MissionStatus;
  steps?: MissionWorkflowStep[];
  stepCountClassName: string;
}) {
  if (steps && steps.length > 0) {
    const completed = steps.filter((s) => s.status === "completed").length;
    return (
      <span
        className="hidden items-center gap-1 sm:inline-flex"
        title={`${completed}/${steps.length} steps`}
        data-step-dots
      >
        <span className="inline-flex items-center gap-0.5">
          {steps.slice(0, 6).map((s) => (
            <span
              key={s.stepId}
              aria-hidden
              className={`h-1.5 w-1.5 rounded-full ${STEP_DOT[s.status]}`}
            />
          ))}
        </span>
        <span className={stepCountClassName}>
          {completed}/{steps.length}
        </span>
      </span>
    );
  }

  // Status-derived compact 5-dot progress gauge when per-row workflow runs are not yet expanded.
  const dotStates: Array<"done" | "active" | "need" | "wait" | "idle" | "cancelled"> =
    status === "completed"
      ? ["done", "done", "done", "done", "done"]
      : status === "cancelled"
        ? ["cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]
        : bucket === "need"
          ? ["done", "done", "need", "idle", "idle"]
          : status === "active"
            ? ["done", "done", "active", "idle", "idle"]
            : status === "paused"
              ? ["done", "wait", "idle", "idle", "idle"]
              : ["wait", "idle", "idle", "idle", "idle"];

  const cls = {
    done: "bg-emerald-500 dark:bg-emerald-400",
    active: "bg-cyan-500 dark:bg-cyan-400 animate-pulse",
    need: "bg-red-500 dark:bg-red-400 animate-pulse",
    wait: "bg-amber-500 dark:bg-amber-400",
    idle: "bg-muted-foreground/25 dark:bg-white/[0.12]",
    cancelled: "bg-muted-foreground/70",
  };

  return (
    <span
      className="hidden items-center gap-1 sm:inline-flex"
      title={BUCKET_LABELS[bucket]}
      data-step-dots
    >
      <span className="inline-flex items-center gap-0.5">
        {dotStates.map((state, idx) => (
          <span key={idx} aria-hidden className={`h-1.5 w-1.5 rounded-full ${cls[state]}`} />
        ))}
      </span>
    </span>
  );
}

export interface MissionRowProps {
  mission: MissionListItem;
  bucket: MissionRadarBucket;
  shortKey: string;
  reason: string | undefined;
  isSelected: boolean;
  workflowTag: string;
  agentName: string | undefined;
  steps: MissionWorkflowStep[] | undefined;
  typography: MissionRowTypography;
  onPreview: (id: string | null) => void;
}

export function MissionRow({
  mission,
  bucket,
  shortKey,
  reason,
  isSelected,
  workflowTag,
  agentName,
  steps,
  typography,
  onPreview,
}: MissionRowProps) {
  return (
    <div
      role="option"
      aria-selected={isSelected}
      data-mission-row={mission.id}
      data-selected={isSelected || undefined}
      data-radar-bucket={bucket}
      onClick={() => onPreview(mission.id)}
      className={`${ROW_GRID} relative min-h-[44px] cursor-pointer border-b border-border/60 px-3 py-1.5 text-sm transition-colors last:border-b-0 dark:border-white/[0.05] ${
        isSelected
          ? "bg-primary/12 shadow-[inset_2px_0_0_var(--primary)]"
          : bucket === "need"
            ? "bg-red-500/5 hover:bg-red-500/10"
            : "hover:bg-accent/50 dark:hover:bg-white/[0.04]"
      } ${bucket === "done" || bucket === "cancelled" ? "opacity-75" : ""}`}
    >
      <span
        aria-hidden
        className={`h-2 w-2 shrink-0 rounded-full ${BUCKET_DOT_CLASS[bucket]}`}
      />

      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={typography.shortKey}>
            {shortKey}
          </span>
          <Link
            to={`/missions/${mission.id}`}
            onClick={(e) => e.stopPropagation()}
            className={typography.titleLink}
          >
            {mission.title}
          </Link>
          <span className={typography.workflowTag}>
            {mission.project?.color && (
              <span
                aria-hidden
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: mission.project.color }}
              />
            )}
            <span className="max-w-[7rem] truncate">{workflowTag}</span>
          </span>
        </div>
        {reason && (
          <span className={typography.reason}>
            개입 필요 · {reason}
          </span>
        )}
      </div>

      <RowStepDots
        bucket={bucket}
        status={mission.status}
        steps={steps}
        stepCountClassName={typography.stepCount}
      />

      <div className="hidden min-w-0 items-center gap-1.5 sm:flex">
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {agentName ?? "—"}
        </span>
      </div>

      <div className="hidden items-center justify-end gap-1.5 sm:flex">
        <span className={typography.updatedAt}>
          {formatCompactTime(mission.updatedAt ?? mission.createdAt)}
        </span>
      </div>
    </div>
  );
}
