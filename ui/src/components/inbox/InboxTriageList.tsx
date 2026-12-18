import { Archive, Check, RotateCcw } from "lucide-react";
import { cn } from "../../lib/utils";
import { triageKey, type TriageItem, type TriageKind, type TriageSummary } from "../../lib/inboxTriage";
import { InboxSelectCheckbox } from "./InboxBulkBar";

export const PILL = "shrink-0 rounded-md px-1.5 py-0.5 text-xs font-bold uppercase leading-3.5 tracking-[0.1em]";

export const CATEGORY: Record<TriageKind, { label: string; className: string }> = {
  issue: {
    label: "Issue",
    className: "border border-blue-500/25 bg-blue-500/10 text-blue-700 dark:border-[var(--pw-cobalt)]/30 dark:bg-[var(--pw-cobalt)]/12 dark:text-[#93c5fd]",
  },
  approval: {
    label: "Approval",
    className: "border border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-[#f59e0b]/35 dark:bg-[#f59e0b]/12 dark:text-[#fcd34d]",
  },
  failed_run: {
    label: "Failed run",
    className: "border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:border-[#f87171]/35 dark:bg-[#f87171]/12 dark:text-[#fca5a5]",
  },
};

export const TACTILE_SURFACE =
  "tactile-card rounded-[12px] border-slate-200/90 bg-white/95 dark:border-white/[0.08] dark:bg-none dark:bg-card";
export const STRIP_CLASS =
  "cockpit-strip tactile-card h-8 w-full gap-0 overflow-x-auto rounded-[12px] border-slate-200/90 bg-white/95 dark:border-white/[0.08] dark:bg-none dark:bg-card";
export const TOOLBAR_CLASS =
  "cockpit-toolbar tactile-card h-10 w-full overflow-x-auto rounded-[12px] border-slate-200/90 bg-white/95 px-2 dark:border-white/[0.08] dark:bg-none dark:bg-card";

export const KBD =
  "rounded-md border border-slate-200/90 bg-white px-1.5 font-mono text-xs leading-4 text-slate-600 shadow-[inset_0_-1px_0_rgba(15,23,42,0.06)] dark:border-white/[0.1] dark:bg-background dark:text-[#8b97ad]";

export function Kbd({ children }: { children: string }) {
  return <kbd className={KBD}>{children}</kbd>;
}

/** Compact scannable master-list row with Combo 1 status pulses and touch-safe quick actions. */
export function TriageListRow({
  item, summary, selected, checked, live, onSelect, onToggleCheck,
  onApprove, approveDisabled, approveTitle,
  onRetry, retryDisabled, retrying, retryTitle, retryLabel,
  onArchive, archiveDisabled, archiveTitle,
}: {
  item: TriageItem; summary: TriageSummary; selected: boolean; checked?: boolean; live: boolean;
  onSelect: () => void; onToggleCheck?: (shiftKey: boolean) => void;
  onApprove?: () => void; approveDisabled?: boolean; approveTitle?: string;
  onRetry?: () => void; retryDisabled?: boolean; retrying?: boolean; retryTitle?: string; retryLabel?: string;
  onArchive?: () => void; archiveDisabled?: boolean; archiveTitle?: string;
}) {
  const retryable = item.kind === "failed_run" && !!onRetry;
  const category = CATEGORY[item.kind];
  const indicatorClass = live
    ? "bg-emerald-700 animate-pulse dark:bg-emerald-300"
    : item.kind === "failed_run"
      ? "bg-rose-500 shadow-[0_0_8px_rgba(248,113,113,0.7)] animate-pulse dark:bg-destructive"
      : item.kind === "approval" && summary.unread
        ? "bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.65)] animate-pulse dark:bg-amber-400"
        : summary.unread
          ? "bg-blue-500 shadow-[0_0_6px_rgba(96,165,250,0.65)] dark:bg-[var(--pw-cobalt)]"
          : "bg-transparent";
  const rowActionBtn =
    "inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center rounded-md border opacity-100 transition-opacity focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-7 sm:min-w-7 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100";
  return (
    <li
      className={cn(
        "group relative flex items-stretch border-b border-border/70 transition-colors last:border-b-0",
        selected
          ? "bg-primary/10 shadow-[inset_2px_0_0_var(--pw-cobalt)]"
          : checked
            ? "bg-accent/40"
            : "hover:bg-accent/40",
      )}
    >
      {onToggleCheck && (
        <div className="flex shrink-0 items-center pl-2.5">
          <InboxSelectCheckbox checked={!!checked} ariaLabel={`Select ${summary.title}`} onToggle={onToggleCheck} />
        </div>
      )}
      <button
        type="button"
        onClick={onSelect}
        data-triage-key={triageKey(item)}
        aria-current={selected ? "true" : undefined}
        className="grid min-w-0 flex-1 cursor-pointer grid-cols-[0.625rem_minmax(0,1fr)] items-start gap-x-2.5 px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className={cn("mt-[6px] h-2 w-2 rounded-full", indicatorClass)} aria-hidden="true" />
        <span className="block min-w-0">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn(PILL, category.className)}>{category.label}</span>
            <span className={cn("min-w-0 truncate text-xs", summary.unread ? "font-semibold text-foreground" : "font-medium text-muted-foreground")}>
              {summary.title}
            </span>
          </span>
          <span className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            {live && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-700/35 bg-emerald-700/10 px-1.5 py-px text-xs font-semibold text-emerald-700 dark:border-emerald-300/35 dark:bg-emerald-300/12 dark:text-emerald-300">
                <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-emerald-700 animate-pulse dark:bg-emerald-300" />
                Live
              </span>
            )}
            <span className="min-w-0 truncate font-medium text-foreground/80">{summary.agent}</span>
            <span className="shrink-0 opacity-50">·</span>
            <span className="shrink-0">{summary.time}</span>
          </span>
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-1 pr-2">
        {onApprove && (
          <button
            type="button"
            data-testid="inbox-row-approve"
            aria-label={`Approve ${summary.title}`}
            disabled={approveDisabled}
            title={approveTitle}
            onClick={(event) => { event.stopPropagation(); if (!approveDisabled) onApprove(); }}
            className={cn(rowActionBtn, "border-primary/40 bg-background/90 text-primary hover:bg-primary/10")}
          >
            <Check className="size-3.5" aria-hidden="true" />
          </button>
        )}
        {retryable && (
          <button
            type="button"
            data-testid="inbox-row-retry"
            onClick={(event) => { event.stopPropagation(); if (!retryDisabled && !retrying) onRetry!(); }}
            disabled={retryDisabled}
            title={retryTitle}
            className="inline-flex min-h-9 items-center gap-1 rounded-md border border-destructive/40 bg-background/90 px-2 py-1 text-xs font-semibold text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7 sm:px-1.5 sm:py-0.5"
          >
            <RotateCcw className="size-3" aria-hidden="true" />
            {retrying ? "Retrying…" : retryLabel ?? "Retry"}
          </button>
        )}
        {onArchive && (
          <button
            type="button"
            data-testid="inbox-row-archive"
            aria-label={item.kind === "issue" ? `Archive ${summary.title}` : `Dismiss ${summary.title}`}
            disabled={archiveDisabled}
            title={archiveTitle}
            onClick={(event) => { event.stopPropagation(); if (!archiveDisabled) onArchive(); }}
            className={cn(rowActionBtn, "border-border bg-background/90 text-muted-foreground hover:bg-accent hover:text-foreground")}
          >
            <Archive className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </li>
  );
}
