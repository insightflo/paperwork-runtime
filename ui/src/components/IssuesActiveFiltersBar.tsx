import { useEffect, useRef } from "react";
import { Loader2, Search, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { paperworkIssueStatusLabel, statusLabel, type IssueViewState } from "./issuesListView";
import { useIssuesUrlSync, type IssuesSyncableViewState } from "../lib/issues-url-sync";
import { IssuesSavedViewsBar } from "./IssuesSavedViewsBar";

export const EMPTY_ISSUES_FILTER_RESET: Pick<IssueViewState, "statuses" | "priorities" | "assignees" | "labels" | "projects"> = {
  statuses: [], priorities: [], assignees: [], labels: [], projects: [],
};

export function hasActiveIssuesFilters(state: IssueViewState): boolean {
  return (
    state.statuses.length > 0 || state.priorities.length > 0 || state.assignees.length > 0 ||
    state.labels.length > 0 || state.projects.length > 0
  );
}

interface IssuesSearchInputProps {
  value: string;
  onChange: (next: string) => void;
  visibleCount: number;
  totalCount: number;
  isSearching?: boolean;
  hasFilters?: boolean;
}

export function IssuesSearchInput({
  value, onChange, visibleCount, totalCount, isSearching = false, hasFilters = false,
}: IssuesSearchInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" ||
          target.isContentEditable || target.closest('[role="dialog"], [role="alertdialog"]'))
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const countText = hasFilters && visibleCount !== totalCount
    ? `${visibleCount} / ${totalCount}`
    : `${visibleCount} ${visibleCount === 1 ? "item" : "items"}`;

  return (
    <div className="flex min-w-0 items-center gap-2" aria-busy={isSearching || undefined}>
      <div className="relative w-48 sm:w-64 md:w-80">
        <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          ref={inputRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              if (value.length > 0) onChange("");
              e.currentTarget.blur();
            }
          }}
          placeholder="Search work..."
          className="h-8 rounded-md border-border bg-card pl-7 pr-8 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 dark:bg-muted/40 sm:text-sm"
          aria-label="Search work"
        />
        <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-1">
          {isSearching && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />}
          {value.length > 0 ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => { onChange(""); inputRef.current?.focus(); }}
              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ) : !isSearching ? (
            <kbd aria-hidden="true" className="pointer-events-none hidden items-center rounded border border-border bg-muted/60 px-1 font-mono text-[10px] text-muted-foreground sm:inline-flex">
              /
            </kbd>
          ) : null}
        </div>
      </div>
      <span className="hidden shrink-0 text-xs text-muted-foreground tabular-nums md:inline" data-testid="issues-result-count">
        {countText}
      </span>
    </div>
  );
}

interface IssuesActiveFiltersBarProps {
  viewState: IssuesSyncableViewState;
  onUpdateView: (patch: Partial<IssuesSyncableViewState>) => void;
  agentNameById: Map<string, string>;
  labels?: Array<{ id: string; name: string }>;
  projects?: Array<{ id: string; name: string }>;
  companyId?: string | null;
  currentUserId?: string | null;
}

export function IssuesActiveFiltersBar({
  viewState, onUpdateView, agentNameById, labels, projects, companyId, currentUserId,
}: IssuesActiveFiltersBarProps) {
  useIssuesUrlSync(viewState, onUpdateView);
  const showActiveFilters = hasActiveIssuesFilters(viewState);

  const labelById = new Map((labels ?? []).map((l) => [l.id, l.name]));
  const projectById = new Map((projects ?? []).map((p) => [p.id, p.name]));
  const assigneeName = (id: string) =>
    id === "__unassigned" ? "No assignee" : id === "__me" ? "Me" : (agentNameById.get(id) ?? id.slice(0, 8));
  const chip = (field: keyof typeof EMPTY_ISSUES_FILTER_RESET, prefix: string, id: string, name: string) => ({
    key: `${field}:${id}`,
    text: `${prefix}: ${name}`,
    ariaLabel: `Remove ${prefix.toLowerCase()} ${name} filter`,
    onRemove: () => onUpdateView({ [field]: viewState[field].filter((v) => v !== id) }),
  });

  const chips = showActiveFilters
    ? [
        ...viewState.statuses.map((s) => chip("statuses", "Status", s, paperworkIssueStatusLabel(s))),
        ...viewState.priorities.map((p) => chip("priorities", "Priority", p, statusLabel(p))),
        ...viewState.assignees.map((a) => chip("assignees", "Assignee", a, assigneeName(a))),
        ...viewState.labels.map((id) => chip("labels", "Label", id, labelById.get(id) ?? id.slice(0, 8))),
        ...viewState.projects.map((id) => chip("projects", "Work Context", id, projectById.get(id) ?? id.slice(0, 8))),
      ]
    : [];

  return (
    <div className="space-y-2 tabular-nums">
      <IssuesSavedViewsBar
        viewState={viewState}
        onUpdateView={onUpdateView}
        companyId={companyId}
        currentUserId={currentUserId}
      />
      {showActiveFilters && (
        <div className="flex flex-wrap items-center gap-1.5" role="region" aria-label="Active filters">
          {chips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              aria-label={chip.ariaLabel}
              onClick={chip.onRemove}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="truncate max-w-44">{chip.text}</span>
              <X className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          ))}
          <button
            type="button"
            aria-label="Clear all filters"
            onClick={() => onUpdateView(EMPTY_ISSUES_FILTER_RESET)}
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-3" aria-hidden="true" />
            <span>Clear all</span>
          </button>
        </div>
      )}
    </div>
  );
}
