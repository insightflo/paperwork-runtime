import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@/lib/router";
import { heartbeatsApi } from "../../api/heartbeats";
import { isHeartbeatPageScopeCurrent } from "../../lib/inbox";
import { createDirectLinkedRunStub } from "../../lib/heartbeat-run-stub";
import { useSidebar } from "../../context/SidebarContext";
import { cn, relativeTime, formatTokens } from "../../lib/utils";
import { Button } from "@/components/ui/button";
import { resolveRunCostPricing, RunCostValue } from "../RunCostValue";
import { runMetrics } from "../../pages/agent-detail-view-helpers";
import { ArrowLeft, CheckCircle2, XCircle, Clock, Timer, Loader2, Slash } from "lucide-react";
import type { HeartbeatRunCursor, HeartbeatRunSummary } from "@paperwork/shared";

export type RunStatusFilter = "all" | "live" | "failed" | "succeeded";

const RUN_FILTER_OPTIONS: { value: RunStatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "live", label: "Live" },
  { value: "failed", label: "Failed" },
  { value: "succeeded", label: "Succeeded" },
];

export function matchesRunStatusFilter(status: string, filter: RunStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "live") return status === "running" || status === "queued";
  if (filter === "failed") return status === "failed" || status === "timed_out";
  return status === "succeeded";
}

const RUN_STATUS_ICONS: Record<string, { icon: typeof CheckCircle2; color: string }> = {
  succeeded: { icon: CheckCircle2, color: "text-emerald-700 dark:text-emerald-400" },
  failed: { icon: XCircle, color: "text-destructive" },
  running: { icon: Loader2, color: "text-cyan-700 dark:text-cyan-400" },
  queued: { icon: Clock, color: "text-amber-700 dark:text-amber-400" },
  timed_out: { icon: Timer, color: "text-orange-700 dark:text-orange-400" },
  cancelled: { icon: Slash, color: "text-muted-foreground" },
};

const SOURCE_LABELS: Record<string, string> = {
  timer: "Timer",
  assignment: "Assignment",
  on_demand: "On-demand",
  automation: "Automation",
};

const PAGE_SIZE = 100;
const RUN_PANEL_CLASS = "tactile-card overflow-hidden rounded-xl border border-border bg-card text-card-foreground";
const EYEBROW_CLASS = "text-[10.5px] font-semibold uppercase text-muted-foreground";

function RunListHeader({
  statusFilter,
  counts,
  onFilterChange,
}: {
  statusFilter: RunStatusFilter;
  counts: Record<RunStatusFilter, number>;
  onFilterChange: (next: RunStatusFilter) => void;
}) {
  return (
    <div className="border-b border-border px-3 py-2.5">
      <div className={EYEBROW_CLASS}>실행 / Execution</div>
      <div className="mt-0.5 text-[11px] text-muted-foreground">Agent execution history</div>
      <div role="group" aria-label="Filter runs by status" className="mt-2 flex flex-wrap gap-1">
        {RUN_FILTER_OPTIONS.map((opt) => {
          const active = statusFilter === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={active}
              onClick={() => onFilterChange(opt.value)}
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors tabular-nums",
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-muted/50 text-muted-foreground hover:bg-accent hover:text-accent-foreground",
              )}
            >
              <span>{opt.label}</span>
              <span className="tabular-nums opacity-85">{counts[opt.value]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function sourceBadgeClass(invocationSource: string): string {
  if (invocationSource === "timer") return "border border-blue-200/80 bg-blue-50 text-blue-700 dark:border-blue-400/25 dark:bg-blue-400/10 dark:text-blue-300";
  if (invocationSource === "assignment") return "border border-violet-200/80 bg-violet-50 text-violet-700 dark:border-violet-400/25 dark:bg-violet-400/10 dark:text-violet-300";
  if (invocationSource === "on_demand") return "border border-cyan-200/80 bg-cyan-50 text-cyan-700 dark:border-cyan-400/25 dark:bg-cyan-400/10 dark:text-cyan-300";
  return "border border-border bg-muted text-muted-foreground";
}

function RunListItem({ run, isSelected, agentId }: { run: HeartbeatRunSummary; isSelected: boolean; agentId: string }) {
  const statusInfo = RUN_STATUS_ICONS[run.status] ?? { icon: Clock, color: "text-muted-foreground" };
  const StatusIcon = statusInfo.icon;
  const metrics = runMetrics(run);
  const pricing = resolveRunCostPricing({
    usageJson: (run.usageJson ?? null) as Record<string, unknown> | null,
    resultJson: "resultJson" in run ? ((run.resultJson ?? null) as Record<string, unknown> | null) : null,
  });
  const summary = run.resultSummary ?? run.error ?? "";

  return (
    <Link
      to={isSelected ? `/agents/${agentId}/runs` : `/agents/${agentId}/runs/${run.id}`}
      className={cn(
        "flex w-full flex-col gap-1 border-b border-border px-3 py-2.5 text-left text-inherit no-underline transition-colors last:border-b-0",
        isSelected ? "border-l-2 border-l-primary bg-accent/70" : "hover:bg-accent/40",
      )}
    >
      <div className="flex items-center gap-2">
        <StatusIcon aria-hidden="true" className={cn("size-3.5 shrink-0", statusInfo.color, run.status === "running" && "animate-spin")} />
        <span className="font-mono text-xs text-muted-foreground">{run.id.slice(0, 8)}</span>
        <span className={cn("inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums", sourceBadgeClass(run.invocationSource))}>
          {SOURCE_LABELS[run.invocationSource] ?? run.invocationSource}
        </span>
        <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
          {relativeTime(run.createdAt)}
        </span>
      </div>
      {summary && (
        <span className="truncate pl-5.5 text-xs text-muted-foreground">{summary.slice(0, 60)}</span>
      )}
      {(metrics.totalTokens > 0 || metrics.cost > 0 || pricing.status === "unknown") && (
        <div className="flex items-center gap-2 pl-5.5 text-[11px] text-muted-foreground tabular-nums">
          {metrics.totalTokens > 0 && <span>{formatTokens(metrics.totalTokens)} tok</span>}
          {(pricing.status === "unknown" || metrics.cost > 0) && (
            <RunCostValue run={run} fractionDigits={3} zeroLabel={null} />
          )}
        </div>
      )}
    </Link>
  );
}

export function AgentRunsTab({
  initialRuns,
  nextCursor,
  companyId,
  agentId,
  agentRouteId,
  selectedRunId,
  renderRunDetail,
}: {
  initialRuns: HeartbeatRunSummary[];
  nextCursor: HeartbeatRunCursor | null;
  companyId: string;
  agentId: string;
  agentRouteId: string;
  selectedRunId: string | null;
  adapterType: string;
  renderRunDetail: (run: HeartbeatRunSummary) => React.ReactNode;
}) {
  const { isMobile } = useSidebar();
  const scopeRef = useRef({ companyId, agentId });
  scopeRef.current = { companyId, agentId };
  const [runs, setRuns] = useState<HeartbeatRunSummary[]>(initialRuns);
  const [cursor, setCursor] = useState<HeartbeatRunCursor | null>(nextCursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const [statusFilter, setStatusFilter] = useState<RunStatusFilter>("all");

  useEffect(() => {
    setRuns(initialRuns);
    setCursor(nextCursor);
  }, [initialRuns, nextCursor]);

  const counts = useMemo<Record<RunStatusFilter, number>>(() => ({
    all: runs.length,
    live: runs.filter((r) => matchesRunStatusFilter(r.status, "live")).length,
    failed: runs.filter((r) => matchesRunStatusFilter(r.status, "failed")).length,
    succeeded: runs.filter((r) => matchesRunStatusFilter(r.status, "succeeded")).length,
  }), [runs]);

  const filteredRuns = useMemo(
    () => (statusFilter === "all" ? runs : runs.filter((r) => matchesRunStatusFilter(r.status, statusFilter))),
    [runs, statusFilter],
  );

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore) return;
    const scope = { companyId, agentId };
    setLoadingMore(true);
    try {
      const page = await heartbeatsApi.page(companyId, { agentId, limit: PAGE_SIZE, cursor });
      if (!isHeartbeatPageScopeCurrent(scopeRef.current, scope)) return;
      setRuns((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        return [...prev, ...page.items.filter((r) => !seen.has(r.id))];
      });
      setCursor(page.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, companyId, agentId]);

  if (runs.length === 0 && !selectedRunId) {
    return (
      <div className={cn(RUN_PANEL_CLASS, "p-4 tabular-nums")}>
        <div className={EYEBROW_CLASS}>실행 / Execution</div>
        <p className="mt-2 text-pretty text-sm text-muted-foreground">No runs yet.</p>
      </div>
    );
  }

  const effectiveRunId = isMobile ? selectedRunId : (selectedRunId ?? filteredRuns[0]?.id ?? runs[0]?.id ?? null);
  const selectedRun = runs.find((r) => r.id === effectiveRunId) ?? null;
  const directLinkedStub = !selectedRun && selectedRunId
    ? createDirectLinkedRunStub(selectedRunId, companyId, agentId)
    : null;
  const detailRun = selectedRun ?? directLinkedStub;

  const emptyFilteredList = filteredRuns.length === 0 ? (
    <div className="px-3 py-6 text-center text-xs text-muted-foreground">
      <p className="text-pretty">No {statusFilter} runs in loaded history.</p>
      <Button type="button" variant="ghost" size="sm" className="mt-2 h-7 text-xs" onClick={() => setStatusFilter("all")}>
        Show all runs
      </Button>
    </div>
  ) : null;

  const loadMoreButton = cursor ? (
    <div className="p-2 text-center">
      <Button type="button" variant="outline" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
        {loadingMore ? "Loading…" : "Load more"}
      </Button>
    </div>
  ) : null;

  if (isMobile) {
    if (detailRun) {
      return (
        <div className="min-w-0 space-y-3 overflow-x-hidden">
          <Link to={`/agents/${agentRouteId}/runs`} className="flex items-center gap-1.5 text-sm text-muted-foreground no-underline transition-colors hover:text-foreground">
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            Back to runs
          </Link>
          {renderRunDetail(detailRun)}
        </div>
      );
    }
    return (
      <div className={cn(RUN_PANEL_CLASS, "overflow-x-hidden tabular-nums")}>
        <RunListHeader statusFilter={statusFilter} counts={counts} onFilterChange={setStatusFilter} />
        {emptyFilteredList ?? filteredRuns.map((run) => (
          <RunListItem key={run.id} run={run} isSelected={false} agentId={agentRouteId} />
        ))}
        {loadMoreButton}
      </div>
    );
  }

  return (
    <div className="flex gap-0 tabular-nums">
      <div className={cn(RUN_PANEL_CLASS, "shrink-0", detailRun ? "w-72" : "w-full")}>
        <div className="sticky top-4 overflow-y-auto" style={{ maxHeight: "calc(100dvh - 2rem)" }}>
          <RunListHeader statusFilter={statusFilter} counts={counts} onFilterChange={setStatusFilter} />
          {emptyFilteredList ?? filteredRuns.map((run) => (
            <RunListItem key={run.id} run={run} isSelected={run.id === effectiveRunId} agentId={agentRouteId} />
          ))}
          {loadMoreButton}
        </div>
      </div>
      {detailRun && <div className="min-w-0 flex-1 pl-4">{renderRunDetail(detailRun)}</div>}
    </div>
  );
}
