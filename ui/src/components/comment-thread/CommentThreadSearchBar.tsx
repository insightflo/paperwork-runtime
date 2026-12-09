import { Search, X } from "lucide-react";
import { cn } from "../../lib/utils";

export type CommentThreadFilterKind = "all" | "comments" | "runs";

export function matchesCommentThreadFilter(
  itemKind: "comment" | "run",
  searchableText: string,
  filterKind: CommentThreadFilterKind,
  query: string,
): boolean {
  if (filterKind === "comments" && itemKind !== "comment") return false;
  if (filterKind === "runs" && itemKind !== "run") return false;
  const needle = query.trim().toLowerCase();
  return !needle || searchableText.toLowerCase().includes(needle);
}

export interface CommentThreadSearchBarProps {
  query: string;
  onQueryChange: (value: string) => void;
  kind: CommentThreadFilterKind;
  onKindChange: (kind: CommentThreadFilterKind) => void;
  totalCount: number;
  matchedCount: number;
  commentCount: number;
  runCount: number;
  onClear: () => void;
}

const FILTER_PILLS: readonly { key: CommentThreadFilterKind; label: string }[] = [
  { key: "all", label: "All" },
  { key: "comments", label: "Comments" },
  { key: "runs", label: "Runs" },
];

export function CommentThreadSearchBar({
  query,
  onQueryChange,
  kind,
  onKindChange,
  totalCount,
  matchedCount,
  commentCount,
  runCount,
  onClear,
}: CommentThreadSearchBarProps) {
  const hasActiveFilter = query.trim().length > 0 || kind !== "all";
  const counts: Record<CommentThreadFilterKind, number> = {
    all: totalCount,
    comments: commentCount,
    runs: runCount,
  };

  return (
    <div
      data-testid="comment-thread-search-bar"
      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card/80 px-2.5 py-2"
    >
      <div className="relative min-w-[160px] flex-1">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-2.5 my-auto size-3.5 text-muted-foreground"
        />
        <input
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing && query) {
              e.preventDefault();
              onQueryChange("");
            }
          }}
          aria-label="Search comments and runs"
          data-testid="comment-thread-search-input"
          placeholder="Search comments & runs..."
          className="h-7 w-full rounded-md border border-input bg-background pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        {query && (
          <button
            type="button"
            aria-label="Clear search query"
            onClick={() => onQueryChange("")}
            className="absolute inset-y-0 right-1.5 my-auto flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X aria-hidden="true" className="size-3" />
          </button>
        )}
      </div>

      <div role="group" aria-label="Filter timeline items" className="flex items-center gap-1">
        {FILTER_PILLS.map((pill) => {
          const active = kind === pill.key;
          return (
            <button
              key={pill.key}
              type="button"
              aria-pressed={active}
              data-thread-filter={pill.key}
              onClick={() => onKindChange(pill.key)}
              className={cn(
                "inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "border-primary bg-primary text-primary-foreground font-medium"
                  : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              <span>{pill.label}</span>
              <span className="font-mono text-[10px] tabular-nums opacity-85">
                {counts[pill.key]}
              </span>
            </button>
          );
        })}
      </div>

      <div className="ml-auto flex items-center gap-2">
        <span
          role="status"
          aria-live="polite"
          data-testid="comment-thread-match-count"
          className="font-mono text-[11px] tabular-nums text-muted-foreground"
        >
          {hasActiveFilter ? `${matchedCount} / ${totalCount} shown` : `${totalCount} total`}
        </span>
        {hasActiveFilter && (
          <button
            type="button"
            data-testid="comment-thread-clear-filters"
            onClick={onClear}
            className="inline-flex h-7 items-center rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}
