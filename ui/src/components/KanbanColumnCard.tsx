import { Link } from "@/lib/router";
import { useDroppable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { AlertTriangle, Plus } from "lucide-react";
import { StatusIcon } from "./StatusIcon";
import { PriorityIcon } from "./PriorityIcon";
import { Identity } from "./Identity";
import { paperworkIssueStatusLabel } from "./issuesListView";
import { cn } from "@/lib/utils";
import type { Issue } from "@paperwork/shared";

export const IN_PROGRESS_WIP_SOFT_CAP = 6;

export function isColumnAttentionState(status: string, count: number): boolean {
  return (
    (status === "in_progress" && count >= IN_PROGRESS_WIP_SOFT_CAP) ||
    (status === "blocked" && count > 0)
  );
}

interface KanbanColumnProps {
  status: string;
  issues: Issue[];
  agentNameById: Map<string, string>;
  liveIssueIds?: Set<string>;
  canWrite: boolean;
  onUpdateIssue: (id: string, data: Record<string, unknown>) => void;
  onQuickAdd?: (status: string) => void;
}

export function KanbanColumn({
  status,
  issues,
  agentNameById,
  liveIssueIds,
  canWrite,
  onUpdateIssue,
  onQuickAdd,
}: KanbanColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id: status, disabled: !canWrite });
  const columnLabel = paperworkIssueStatusLabel(status);
  const needsAttention = isColumnAttentionState(status, issues.length);
  const attentionTitle =
    status === "in_progress" && needsAttention
      ? `WIP soft cap reached (${issues.length}/${IN_PROGRESS_WIP_SOFT_CAP})`
      : status === "blocked" && needsAttention
        ? `${issues.length} blocked work item${issues.length === 1 ? "" : "s"}`
        : undefined;

  return (
    <section
      aria-label={`${columnLabel} (${issues.length})`}
      data-kanban-column={status}
      className="flex w-[272px] min-w-[272px] shrink-0 snap-start flex-col"
    >
      <div className="mb-1.5 flex items-center gap-1.5 px-1.5 py-1.5 tabular-nums">
        <StatusIcon status={status} />
        <h3 className="truncate text-xs font-semibold text-muted-foreground">
          {columnLabel}
        </h3>
        <span
          data-kanban-count={status}
          data-attention={needsAttention ? "true" : undefined}
          title={attentionTitle}
          className={cn(
            "ml-auto inline-flex min-w-6 items-center justify-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-xs font-semibold tabular-nums",
            needsAttention
              ? "border-[var(--pw-token-warning)] bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]"
              : "border-border bg-card text-muted-foreground",
          )}
        >
          {needsAttention && (
            <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span>{issues.length}</span>
          {attentionTitle && <span className="sr-only"> ({attentionTitle})</span>}
        </span>
        {canWrite && onQuickAdd && (
          <button
            type="button"
            aria-label={`New Work Item in ${columnLabel}`}
            title={`New Work Item in ${columnLabel}`}
            onClick={() => onQuickAdd(status)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-transparent text-muted-foreground transition-colors duration-150 hover:border-border hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      <div
        ref={setNodeRef}
        className={cn(
          "min-h-32 flex-1 space-y-2 rounded-xl border p-2 transition-colors duration-150",
          isOver && canWrite
            ? "border-[var(--pw-token-accent)] bg-[var(--pw-token-accent-soft)]"
            : "border-border bg-muted/40",
        )}
      >
        <SortableContext
          items={issues.map((i) => i.id)}
          strategy={verticalListSortingStrategy}
        >
          {issues.length === 0 ? (
            <div
              data-kanban-empty={status}
              className={cn(
                "flex min-h-24 flex-col items-center justify-center rounded-sm border border-dashed px-3 py-4 text-center text-xs text-muted-foreground transition-colors duration-150",
                isOver && canWrite
                  ? "border-[var(--pw-token-accent)] bg-[var(--pw-token-accent-soft)] text-foreground"
                  : "border-border bg-background/50",
              )}
            >
              <span className="text-pretty">
                {isOver && canWrite
                  ? `Drop to move to ${columnLabel}`
                  : canWrite
                    ? "No items · Drop here"
                    : "No items"}
              </span>
            </div>
          ) : (
            issues.map((issue) => (
              <KanbanCard
                key={issue.id}
                issue={issue}
                agentNameById={agentNameById}
                isLive={liveIssueIds?.has(issue.id)}
                canWrite={canWrite}
                onUpdateIssue={onUpdateIssue}
              />
            ))
          )}
        </SortableContext>
      </div>
    </section>
  );
}

interface KanbanCardProps {
  issue: Issue;
  agentNameById: Map<string, string>;
  isLive?: boolean;
  isOverlay?: boolean;
  canWrite: boolean;
  onUpdateIssue?: (id: string, data: Record<string, unknown>) => void;
}

export function KanbanCard({
  issue,
  agentNameById,
  isLive,
  isOverlay,
  canWrite,
  onUpdateIssue,
}: KanbanCardProps) {
  const canDrag = canWrite && !isOverlay;
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: issue.id, data: { issue }, disabled: !canDrag });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const identifier = issue.identifier ?? issue.id.slice(0, 8);
  const assigneeName = issue.assigneeAgentId
    ? (agentNameById.get(issue.assigneeAgentId) ?? null)
    : null;
  const canEdit = canDrag && Boolean(onUpdateIssue);

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...(canDrag ? attributes : {})}
      {...(canDrag ? listeners : {})}
      aria-label={canDrag ? `Drag ${identifier} ${issue.title}` : undefined}
      data-kanban-card={issue.id}
      className={cn(
        "rounded-md border border-border bg-card p-2.5 text-foreground shadow-xs transition-[border-color,background-color,box-shadow,opacity] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        canDrag ? "cursor-grab active:cursor-grabbing" : "cursor-default",
        isDragging && !isOverlay && "opacity-30",
        isOverlay
          ? "border-[var(--pw-token-accent)] shadow-md ring-1 ring-[var(--pw-token-accent)]"
          : "hover:border-[var(--pw-token-border-strong)] hover:shadow-sm",
      )}
    >
      <Link
        to={`/issues/${issue.identifier ?? issue.id}`}
        className="block rounded-sm text-inherit no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={(e) => {
          if (isDragging) e.preventDefault();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
        }}
      >
        <div className="mb-1.5 flex items-center gap-1.5">
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
            {identifier}
          </span>
          {isLive && (
            <span
              className="relative flex size-2 shrink-0"
              title="Live run active"
              aria-label="Live run active"
            >
              <span className="absolute inline-flex size-full rounded-full bg-[var(--pw-token-success)] opacity-70 motion-safe:animate-pulse" />
              <span className="relative inline-flex size-2 rounded-full bg-[var(--pw-token-success)]" />
            </span>
          )}
        </div>
        <p className="mb-2 line-clamp-2 text-pretty text-sm leading-snug text-foreground">
          {issue.title}
        </p>
      </Link>

      <div
        className="flex items-center gap-2 border-t border-border pt-2"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <StatusIcon
          status={issue.status}
          onChange={
            canEdit
              ? (nextStatus) => {
                  if (nextStatus !== issue.status) {
                    onUpdateIssue?.(issue.id, { status: nextStatus });
                  }
                }
              : undefined
          }
        />
        <PriorityIcon
          priority={issue.priority}
          onChange={
            canEdit
              ? (nextPriority) => {
                  if (nextPriority !== issue.priority) {
                    onUpdateIssue?.(issue.id, { priority: nextPriority });
                  }
                }
              : undefined
          }
        />
        {issue.assigneeAgentId && (
          <div className="ml-auto min-w-0 truncate">
            {assigneeName ? (
              <Identity name={assigneeName} size="xs" />
            ) : (
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {issue.assigneeAgentId.slice(0, 8)}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
