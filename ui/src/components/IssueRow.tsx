import type { ReactNode } from "react";
import type { Issue } from "@paperwork/shared";
import { Check } from "lucide-react";
import { Link } from "@/lib/router";
import { cn } from "../lib/utils";
import { PriorityIcon } from "./PriorityIcon";
import { StatusIcon } from "./StatusIcon";
import type { IssueListDensity } from "./issuesListView";

type UnreadState = "hidden" | "visible" | "fading";

interface IssueRowProps {
  issue: Issue;
  issueLinkState?: unknown;
  mobileLeading?: ReactNode;
  desktopMetaLeading?: ReactNode;
  desktopLeadingSpacer?: boolean;
  mobileMeta?: ReactNode;
  desktopTrailing?: ReactNode;
  trailingMeta?: ReactNode;
  unreadState?: UnreadState | null;
  onMarkRead?: () => void;
  selected?: boolean;
  onToggleSelect?: (issueId: string, shiftKey: boolean) => void;
  canWrite?: boolean;
  density?: IssueListDensity;
  className?: string;
}

export function IssueRow({
  issue,
  issueLinkState,
  mobileLeading,
  desktopMetaLeading,
  desktopLeadingSpacer = false,
  mobileMeta,
  desktopTrailing,
  trailingMeta,
  unreadState = null,
  onMarkRead,
  selected = false,
  onToggleSelect,
  canWrite,
  density = "comfortable",
  className,
}: IssueRowProps) {
  const issuePathId = issue.identifier ?? issue.id;
  const identifier = issue.identifier ?? issue.id.slice(0, 8);
  const showUnreadSlot = unreadState !== null;
  const showUnreadDot = unreadState === "visible" || unreadState === "fading";
  const showSelect = Boolean(onToggleSelect) && canWrite !== false;

  return (
    <Link
      to={`/issues/${issuePathId}`}
      state={issueLinkState}
      data-density={density}
      data-selected={selected ? "true" : undefined}
      className={cn(
        "flex min-h-12 items-start border-b border-border pl-2 pr-3 no-underline text-inherit transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring last:border-b-0 sm:min-h-0 sm:items-center sm:pl-2",
        density === "compact" ? "gap-2 py-2 text-xs sm:gap-1.5 sm:py-1" : "gap-2.5 py-3 text-sm sm:gap-2 sm:py-2",
        selected && "bg-accent/40",
        className,
      )}
    >
      {showSelect ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label={`Select work item ${issue.identifier ?? issue.title}`}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onToggleSelect!(issue.id, event.shiftKey);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.stopPropagation();
              onToggleSelect!(issue.id, event.shiftKey);
            }
          }}
          className="group/check -my-2 -ml-1 inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:my-0 sm:ml-0 sm:min-h-0 sm:min-w-0 sm:size-4"
        >
          <span
            className={cn(
              "inline-flex size-4 items-center justify-center rounded-[4px] border transition-colors",
              selected
                ? "border-primary bg-primary text-primary-foreground"
                : "border-input bg-background text-transparent group-hover/check:border-ring",
            )}
          >
            {selected ? <Check className="size-3" aria-hidden="true" /> : null}
          </span>
        </button>
      ) : null}
      <span className="flex shrink-0 items-center pt-0.5 sm:hidden">
        {mobileLeading ?? <StatusIcon status={issue.status} />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 sm:contents">
        <span className={cn(
          "line-clamp-2 leading-snug sm:order-2 sm:min-w-0 sm:flex-1 sm:truncate sm:line-clamp-none sm:leading-normal",
          density === "compact" ? "text-xs" : "text-sm",
        )}>
          {issue.title}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs sm:order-1 sm:flex-nowrap sm:shrink-0">
          {desktopLeadingSpacer && !showSelect ? (
            <span className="hidden w-3.5 shrink-0 sm:block" />
          ) : null}
          {desktopMetaLeading ?? (
            <>
              <span className="hidden sm:inline-flex">
                <PriorityIcon priority={issue.priority} />
              </span>
              <span className="hidden shrink-0 sm:inline-flex">
                <StatusIcon status={issue.status} />
              </span>
              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                {identifier}
              </span>
            </>
          )}
          {mobileMeta ? (
            <>
              <span className="text-xs text-muted-foreground/70 sm:hidden" aria-hidden="true">
                &middot;
              </span>
              <span className="min-w-0 truncate text-xs tabular-nums text-muted-foreground sm:hidden">
                {mobileMeta}
              </span>
            </>
          ) : null}
        </span>
      </span>
      {(desktopTrailing || trailingMeta) ? (
        <span className="ml-auto hidden min-w-0 shrink-0 items-center gap-2 sm:order-3 sm:flex sm:gap-3">
          {desktopTrailing ? (
            <span className="flex min-w-0 items-center gap-2 overflow-hidden sm:gap-3">{desktopTrailing}</span>
          ) : null}
          {trailingMeta ? (
            <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">{trailingMeta}</span>
          ) : null}
        </span>
      ) : null}
      {showUnreadSlot ? (
        <span className="inline-flex size-4 shrink-0 items-center justify-center self-center">
          {showUnreadDot ? (
            <button
              type="button"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onMarkRead?.();
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  event.stopPropagation();
                  onMarkRead?.();
                }
              }}
              className="-mr-2 inline-flex min-h-11 min-w-11 items-center justify-center rounded-full transition-colors hover:bg-[var(--pw-cobalt-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:mr-0 sm:min-h-0 sm:min-w-0 sm:size-4"
              aria-label="Mark as read"
            >
              <span
                className={cn(
                  "block size-2 rounded-full bg-[var(--pw-cobalt)] transition-opacity duration-200",
                  unreadState === "fading" ? "opacity-0" : "opacity-100",
                )}
              />
            </button>
          ) : (
            <span className="inline-flex size-4" aria-hidden="true" />
          )}
        </span>
      ) : null}
    </Link>
  );
}
