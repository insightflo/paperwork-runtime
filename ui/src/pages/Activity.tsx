import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useInRouterContext } from "@/lib/router";
import { api } from "../api/client";
import { agentsApi } from "../api/agents";
import { ACTIVE_ISSUE_STATUS_FILTER, issuesApi } from "../api/issues";
import { projectsApi } from "../api/projects";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { EmptyState } from "../components/EmptyState";
import { ActivityRow } from "../components/ActivityRow";
import { PageSkeleton } from "../components/PageSkeleton";
import { CompactPagination, PAGE_SIZE, PAGE_WINDOW_KEY, pageOffset, splitFetchedPage, useScrollToTopOnPageChange } from "../components/CompactPagination";
import { OperatorDecisionActivity } from "../components/OperatorDecisionActivity";
import { ActivityFilterBar, downloadActivityCsv, matchesActivityPeriod, type ActivityPeriod } from "../components/activity/ActivityFilterBar";
import { Button } from "@/components/ui/button";
import { useListSearchShortcut } from "../hooks/useListSearchShortcut";
import { History } from "lucide-react";
import { cn } from "../lib/utils";
import type { Agent, ActivityEvent } from "@paperwork/shared";

export type ActivityCategory = "all" | "agent" | "mission" | "decision" | "worktree";
export interface ActivityUrlState { category: ActivityCategory; q: string; period: ActivityPeriod; page: number; }
export interface ActivityDiffBadge { from: string; to: string; }

const VALID_CATEGORIES = new Set<ActivityCategory>(["all", "agent", "mission", "decision", "worktree"]);
const VALID_PERIODS = new Set<ActivityPeriod>(["all", "24h", "7d", "30d"]);
const DEFAULT_URL_STATE: ActivityUrlState = { category: "all", q: "", period: "all", page: 1 };
const NEXT_PAGE_PREFETCH_STALE_MS = 30_000;

export function parseActivityCategory(raw: string | null | undefined): ActivityCategory {
  const norm = raw?.trim().toLowerCase() as ActivityCategory | undefined;
  return norm && VALID_CATEGORIES.has(norm) ? norm : "all";
}
export function parseActivityPeriod(raw: string | null | undefined): ActivityPeriod {
  const norm = raw?.trim().toLowerCase() as ActivityPeriod | undefined;
  return norm && VALID_PERIODS.has(norm) ? norm : "all";
}
export function parseActivityPage(raw: string | null | undefined): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

export function readActivityUrlState(search?: string): ActivityUrlState {
  const params = new URLSearchParams(search !== undefined ? search : typeof window !== "undefined" ? window.location.search : "");
  return {
    category: parseActivityCategory(params.get("category")),
    q: params.get("q") ?? "",
    period: parseActivityPeriod(params.get("period")),
    page: parseActivityPage(params.get("page")),
  };
}

export function buildActivityUrlSearch(currentSearch: string, state: ActivityUrlState): string {
  const params = new URLSearchParams(currentSearch);
  if (state.category !== "all") params.set("category", state.category); else params.delete("category");
  const q = state.q.trim();
  if (q) params.set("q", q); else params.delete("q");
  if (state.period !== "all") params.set("period", state.period); else params.delete("period");
  if (state.page > 1) params.set("page", String(state.page)); else params.delete("page");
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function syncActivityUrlState(state: ActivityUrlState): void {
  if (typeof window === "undefined" || typeof window.history?.replaceState !== "function") return;
  const nextUrl = `${window.location.pathname}${buildActivityUrlSearch(window.location.search, state)}${window.location.hash}`;
  if (nextUrl !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    window.history.replaceState(window.history.state, "", nextUrl);
  }
}

const fetchActivityPage = (companyId: string, offset: number) =>
  api.get<ActivityEvent[]>(`/companies/${companyId}/activity?limit=${PAGE_SIZE + 1}&offset=${offset}`);
const activityPageKey = (companyId: string, page: number) => [...queryKeys.activity(companyId), PAGE_WINDOW_KEY, PAGE_SIZE, page] as const;

const CATEGORY_PILLS: { id: ActivityCategory; label: string; dot: string }[] = [
  { id: "all", label: "전체", dot: "bg-[var(--pw-cobalt)]" },
  { id: "agent", label: "에이전트", dot: "bg-[var(--pw-emerald)]" },
  { id: "mission", label: "미션", dot: "bg-[var(--pw-cobalt)]" },
  { id: "decision", label: "결정", dot: "bg-[var(--pw-amber)]" },
  { id: "worktree", label: "워크트리", dot: "bg-muted-foreground" },
];

const STRIP_CELL_CLASS = "cockpit-cell min-w-[5.5rem] flex-1 cursor-pointer justify-center py-2 sm:py-0 transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const STRIP_CELL_ACTIVE_CLASS = "bg-accent text-accent-foreground shadow-[inset_0_-2px_0_var(--pw-emerald)]";
const STRIP_CLASS = "cockpit-strip tactile-card min-h-8 h-auto flex-wrap sm:h-8 sm:flex-nowrap w-full gap-x-0 gap-y-1 overflow-x-auto rounded-[12px] border-border bg-card";
const FEED_CLASS = "tactile-card space-y-1 overflow-hidden rounded-[12px] border-border bg-muted/40 p-1 transition-opacity";
const ROW_CARD_CLASS = "tactile-card tactile-card-interactive min-w-0 overflow-hidden [&_article]:min-w-0 [&_*]:break-words rounded-[8px] border-border/80 bg-card shadow-xs [&_article]:px-3 [&_article]:py-1.5";
const PAGER_CLASS = "relative w-full flex-wrap rounded-[12px] border-border bg-card text-foreground [&_button]:text-muted-foreground [&_button:hover]:bg-accent [&_button:hover]:text-foreground [&_span]:text-muted-foreground [&_b]:text-foreground [&_svg]:text-[var(--pw-cobalt)]";

export function categorizeActivityEvent(event: ActivityEvent): Exclude<ActivityCategory, "all"> | null {
  const hay = `${event.entityType} ${event.action}`.toLowerCase();
  if (hay.includes("operator_decision") || hay.includes("decision")) return "decision";
  if (hay.includes("worktree") || hay.includes("workspace")) return "worktree";
  if (hay.includes("mission") || hay.includes("goal")) return "mission";
  if (hay.includes("agent") || hay.includes("heartbeat") || hay.includes("run")) return "agent";
  return null;
}

export function extractActivityDiff(details: Record<string, unknown> | null): ActivityDiffBadge | null {
  if (!details) return null;
  for (const [fromKey, toKey] of [["before", "after"], ["from", "to"], ["previousStatus", "status"]] as const) {
    const from = details[fromKey];
    const to = details[toKey];
    if (from != null && to != null && String(from) !== String(to)) {
      return { from: String(from).slice(0, 40), to: String(to).slice(0, 40) };
    }
  }
  return null;
}

function DiffBadge({ diff }: { diff: ActivityDiffBadge }) {
  return (
    <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono" title="변경 전 → 변경 후">
      <span style={{ color: "var(--pw-token-diff-before-text)", backgroundColor: "var(--pw-token-diff-before-bg)" }} className="rounded px-1">{diff.from}</span>
      <span className="text-muted-foreground">→</span>
      <span style={{ color: "var(--pw-token-diff-after-text)", backgroundColor: "var(--pw-token-diff-after-bg)" }} className="rounded px-1">{diff.to}</span>
    </span>
  );
}

export function Activity() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const inRouter = useInRouterContext();
  const urlSyncActive = inRouter || (typeof window !== "undefined" && (window.location.pathname !== "/" || window.location.search.length > 0));
  const [navState, setNavState] = useState<ActivityUrlState & { companyKey: string | null }>(() => ({
    ...(urlSyncActive ? readActivityUrlState(window.location.search) : DEFAULT_URL_STATE),
    companyKey: selectedCompanyId,
  }));
  const { category, q: searchQuery, period } = navState;
  const page = navState.companyKey === selectedCompanyId ? navState.page : 1;
  const navRef = useRef({ category, q: searchQuery, period, page, companyKey: selectedCompanyId, urlSyncActive });
  navRef.current = { category, q: searchQuery, period, page, companyKey: selectedCompanyId, urlSyncActive };

  const applyUrlPatch = useCallback((patch: Partial<ActivityUrlState>) => {
    const cur = navRef.current;
    const next: ActivityUrlState = {
      category: patch.category !== undefined ? parseActivityCategory(patch.category) : cur.category,
      q: patch.q !== undefined ? patch.q : cur.q,
      period: patch.period !== undefined ? parseActivityPeriod(patch.period) : cur.period,
      page: patch.page !== undefined ? Math.max(1, Math.trunc(patch.page)) : cur.page,
    };
    navRef.current = { ...cur, ...next };
    setNavState({ ...next, companyKey: cur.companyKey });
    if (cur.urlSyncActive) syncActivityUrlState(next);
  }, []);

  const setCategory = useCallback((next: ActivityCategory) => applyUrlPatch({ category: next, page: 1 }), [applyUrlPatch]);
  const setSearchQuery = useCallback((next: string) => applyUrlPatch({ q: next, page: 1 }), [applyUrlPatch]);
  const setPeriod = useCallback((next: ActivityPeriod) => applyUrlPatch({ period: next, page: 1 }), [applyUrlPatch]);
  const setPage = useCallback((next: number) => applyUrlPatch({ page: next }), [applyUrlPatch]);
  const resetFilters = useCallback(() => applyUrlPatch(DEFAULT_URL_STATE), [applyUrlPatch]);

  useEffect(() => {
    if (navState.companyKey === selectedCompanyId) return;
    const next: ActivityUrlState = { category: navState.category, q: navState.q, period: navState.period, page: 1 };
    setNavState({ ...next, companyKey: selectedCompanyId });
    if (urlSyncActive && navState.page !== 1) syncActivityUrlState(next);
  }, [selectedCompanyId, navState.companyKey, navState.category, navState.q, navState.period, navState.page, urlSyncActive]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => setNavState({ ...readActivityUrlState(window.location.search), companyKey: navRef.current.companyKey });
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  useScrollToTopOnPageChange(page, listRef);
  useListSearchShortcut(searchInputRef, { value: searchQuery, onClear: () => setSearchQuery("") });
  useEffect(() => { setBreadcrumbs([{ label: "Activity" }]); }, [setBreadcrumbs]);

  const { data, isLoading, isFetching, isPlaceholderData, error } = useQuery({
    queryKey: activityPageKey(selectedCompanyId!, page),
    queryFn: () => fetchActivityPage(selectedCompanyId!, pageOffset(page)),
    enabled: !!selectedCompanyId,
    placeholderData: keepPreviousData,
  });
  const { items: activityEvents, hasMore } = useMemo(() => splitFetchedPage(data), [data]);

  useEffect(() => {
    if (data && !isPlaceholderData && activityEvents.length === 0 && page > 1) setPage(page - 1);
  }, [data, isPlaceholderData, activityEvents.length, page, setPage]);

  useEffect(() => {
    if (!selectedCompanyId || !hasMore || isPlaceholderData) return;
    const next = page + 1;
    void queryClient.prefetchQuery({
      queryKey: activityPageKey(selectedCompanyId, next),
      queryFn: () => fetchActivityPage(selectedCompanyId, pageOffset(next)),
      staleTime: NEXT_PAGE_PREFETCH_STALE_MS,
    });
  }, [queryClient, selectedCompanyId, hasMore, isPlaceholderData, page]);

  const { data: agents } = useQuery({ queryKey: queryKeys.agents.list(selectedCompanyId!), queryFn: () => agentsApi.list(selectedCompanyId!), enabled: !!selectedCompanyId });
  const { data: issues } = useQuery({ queryKey: queryKeys.issues.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }), queryFn: () => issuesApi.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }), enabled: !!selectedCompanyId });
  const { data: projects } = useQuery({ queryKey: queryKeys.projects.list(selectedCompanyId!), queryFn: () => projectsApi.list(selectedCompanyId!), enabled: !!selectedCompanyId });

  const agentMap = useMemo(() => new Map<string, Agent>((agents ?? []).map((a) => [a.id, a])), [agents]);
  const entityNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of issues ?? []) map.set(`issue:${i.id}`, i.identifier ?? i.id.slice(0, 8));
    for (const a of agents ?? []) map.set(`agent:${a.id}`, a.name);
    for (const p of projects ?? []) map.set(`project:${p.id}`, p.name);
    return map;
  }, [issues, agents, projects]);
  const entityTitleMap = useMemo(() => new Map<string, string>((issues ?? []).map((i) => [`issue:${i.id}`, i.title])), [issues]);

  const periodEvents = useMemo(() => (period === "all" ? activityEvents : activityEvents.filter((e) => matchesActivityPeriod(e.createdAt, period))), [activityEvents, period]);
  const categoryCounts = useMemo(() => {
    const counts: Record<ActivityCategory, number> = { all: 0, agent: 0, mission: 0, decision: 0, worktree: 0 };
    for (const event of periodEvents) {
      counts.all += 1;
      const key = categorizeActivityEvent(event);
      if (key) counts[key] += 1;
    }
    return counts;
  }, [periodEvents]);

  const filtered = useMemo(() => {
    let events = category === "all" ? periodEvents : periodEvents.filter((e) => categorizeActivityEvent(e) === category);
    const q = searchQuery.trim().toLowerCase();
    if (q) events = events.filter((e) => `${e.action} ${e.entityType} ${e.actorId} ${e.agentId ?? ""} ${JSON.stringify(e.details ?? {})}`.toLowerCase().includes(q));
    return events;
  }, [periodEvents, category, searchQuery]);
  const filterActive = category !== "all" || period !== "all" || searchQuery.trim() !== "";

  if (!selectedCompanyId) return <EmptyState icon={History} message="Select a company to view activity." />;
  if (isLoading) return <PageSkeleton variant="list" />;

  return (
    <div className="space-y-2 tabular-nums">
      <div className={STRIP_CLASS} role="group" aria-label="활동 유형별 건수" title="현재 페이지 기준 건수">
        {CATEGORY_PILLS.map((pill) => {
          const active = category === pill.id;
          return (
            <button key={pill.id} type="button" aria-pressed={active} onClick={() => setCategory(pill.id)} className={cn(STRIP_CELL_CLASS, active && STRIP_CELL_ACTIVE_CLASS)}>
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${pill.dot}`} />
              <span className="truncate uppercase tracking-wide">{pill.label}</span>
              <b className="ml-1 font-semibold text-foreground">{data ? categoryCounts[pill.id] : "—"}</b>
            </button>
          );
        })}
        <div className={cn(STRIP_CELL_CLASS, "cursor-default")} aria-live="polite" aria-atomic="true">
          <span className="truncate uppercase tracking-wide">표시</span>
          <b className="ml-1 text-[var(--pw-cobalt)]">{filtered.length}</b>
        </div>
      </div>

      <ActivityFilterBar
        searchQuery={searchQuery} onSearchChange={setSearchQuery} searchInputRef={searchInputRef}
        period={period} onPeriodChange={setPeriod} filterActive={filterActive}
        onResetFilters={resetFilters} filteredCount={filtered.length}
        onExportCsv={() => downloadActivityCsv(filtered)}
      />

      {error && <p role="alert" aria-live="polite" className="text-sm text-destructive">{error.message}</p>}
      <CompactPagination page={page} count={filtered.length} hasMore={hasMore} loading={isFetching} onPageChange={setPage} className={PAGER_CLASS} />

      {filtered.length === 0 && !isFetching && (
        filterActive ? (
          <div className="tactile-card flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border/80 bg-card/40 px-6 py-10 text-center">
            <History className="size-5 text-muted-foreground/70" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground/90 text-pretty">이 페이지에 조건에 맞는 활동이 없습니다.</p>
            <Button type="button" variant="outline" size="sm" onClick={resetFilters}>Reset filters</Button>
          </div>
        ) : <EmptyState icon={History} message="No activity yet." />
      )}

      {filtered.length > 0 && (
        <div ref={listRef} aria-busy={isFetching} className={cn(FEED_CLASS, isFetching && "opacity-70")}>
          {filtered.map((event) => {
            const diff = extractActivityDiff(event.details);
            const row = event.action.startsWith("operator_decision.")
              ? <OperatorDecisionActivity key={event.id} event={event} />
              : <ActivityRow key={event.id} event={event} agentMap={agentMap} entityNameMap={entityNameMap} entityTitleMap={entityTitleMap} showCopyJson />;
            return (
              <div key={event.id} className={ROW_CARD_CLASS}>
                {row}
                {diff && <div className="px-3 pb-1.5 -mt-1"><DiffBadge diff={diff} /></div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
