import type { RefObject } from "react";
import { Download, RotateCcw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "../../lib/utils";
import type { ActivityEvent } from "@paperwork/shared";

export type ActivityPeriod = "all" | "24h" | "7d" | "30d";

export const ACTIVITY_PERIOD_OPTIONS: readonly { id: ActivityPeriod; label: string }[] = [
  { id: "all", label: "All" },
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
];

const PERIOD_WINDOW_MS: Record<Exclude<ActivityPeriod, "all">, number> = {
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

export function matchesActivityPeriod(createdAt: Date | string, period: ActivityPeriod, nowMs: number = Date.now()): boolean {
  if (period === "all") return true;
  const ts = createdAt instanceof Date ? createdAt.getTime() : Date.parse(String(createdAt));
  return Number.isFinite(ts) && nowMs - ts <= PERIOD_WINDOW_MS[period];
}

const CSV_HEADERS = ["id", "createdAt", "actorType", "actorId", "action", "entityType", "entityId", "agentId", "runId", "details"] as const;

/** RFC 4180 CSV cell formatter with formula-injection (`=+-@`, tab/CR) prefix guard. */
export function sanitizeCsvCell(value: unknown): string {
  const raw = value == null ? "" : value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  const guarded = /^[\t\r ]*[=+\-@]/.test(raw) || /^[\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

export function buildActivityCsv(events: readonly ActivityEvent[]): string {
  const lines = [CSV_HEADERS.join(",")];
  for (const e of events) {
    lines.push([e.id, e.createdAt, e.actorType, e.actorId, e.action, e.entityType, e.entityId, e.agentId ?? "", e.runId ?? "", e.details ?? ""].map(sanitizeCsvCell).join(","));
  }
  return lines.join("\r\n");
}

export function downloadActivityCsv(events: readonly ActivityEvent[], filename = "activity-log.csv"): void {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
  const url = URL.createObjectURL(new Blob([`\uFEFF${buildActivityCsv(events)}`], { type: "text/csv;charset=utf-8;" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

interface ActivityFilterBarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  period: ActivityPeriod;
  onPeriodChange: (period: ActivityPeriod) => void;
  filterActive: boolean;
  onResetFilters: () => void;
  filteredCount: number;
  onExportCsv: () => void;
}

const TOOLBAR_CLASS = "cockpit-toolbar tactile-card flex min-h-10 h-auto py-1.5 flex-wrap gap-y-1.5 sm:h-10 sm:py-0 w-full items-center gap-x-2 rounded-[12px] border-border bg-card px-2";
const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ActivityFilterBar({
  searchQuery, onSearchChange, searchInputRef, period, onPeriodChange, filterActive, onResetFilters, filteredCount, onExportCsv,
}: ActivityFilterBarProps) {
  return (
    <div className={TOOLBAR_CLASS}>
      <div className="relative flex-1 basis-full min-w-0 sm:basis-auto sm:min-w-[10rem]">
        <Search aria-hidden="true" className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={searchInputRef}
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.key === "Escape" && searchQuery) {
              e.preventDefault();
              onSearchChange("");
            }
          }}
          placeholder="활동 검색…"
          aria-label="활동 검색"
          className="h-7 w-full rounded-md border border-border bg-muted/60 pl-7 pr-8 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
        />
        {searchQuery ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Clear search"
            onClick={() => { onSearchChange(""); searchInputRef.current?.focus(); }}
            className="absolute right-1 top-1/2 size-5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" aria-hidden="true" />
          </Button>
        ) : (
          <kbd aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-border bg-card px-1 font-mono text-[10px] leading-4 text-muted-foreground">/</kbd>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-muted/50 p-0.5" role="group" aria-label="기간 필터">
        {ACTIVITY_PERIOD_OPTIONS.map((opt) => {
          const active = period === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              data-period={opt.id}
              aria-pressed={active}
              onClick={() => onPeriodChange(opt.id)}
              className={cn(
                "h-6 cursor-pointer rounded px-2 text-xs font-medium tabular-nums transition-colors",
                FOCUS_RING,
                active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      {filterActive && (
        <button
          type="button"
          onClick={onResetFilters}
          aria-label="Reset filters"
          className={cn("inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border bg-muted/60 px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent", FOCUS_RING)}
        >
          <RotateCcw className="size-3 text-muted-foreground" aria-hidden="true" />
          <span>Reset Filters</span>
        </button>
      )}

      <button
        type="button"
        onClick={onExportCsv}
        disabled={filteredCount === 0}
        aria-label="Export filtered activity as CSV"
        className={cn("inline-flex h-7 ml-auto shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border bg-card px-2 text-xs font-medium tabular-nums text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-45", FOCUS_RING)}
      >
        <Download className="size-3 text-muted-foreground" aria-hidden="true" />
        <span>CSV</span>
        <span className="font-mono text-[11px] text-muted-foreground">({filteredCount})</span>
      </button>
    </div>
  );
}
