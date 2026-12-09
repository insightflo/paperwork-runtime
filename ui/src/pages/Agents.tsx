import { useState, useEffect, useMemo, useRef } from "react";
import { useNavigate, useLocation } from "@/lib/router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { agentsApi, type OrgNode } from "../api/agents";
import { heartbeatsApi } from "../api/heartbeats";
import { dashboardApi } from "../api/dashboard";
import { useCompany } from "../context/CompanyContext";
import { useDialog } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useSidebar } from "../context/SidebarContext";
import { useOptionalToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { agentStatusDot, agentStatusDotDefault } from "../lib/status-colors";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { cn, agentRouteRef, agentUrl } from "../lib/utils";
import {
  AgentTelemetryCard,
  filterTelemetryAgents,
  type AgentLiveRunSummary,
  type AgentUsageSummary,
  type TelemetryStatusFilter,
} from "../components/agents/AgentTelemetryCard";
import {
  AgentRow,
  OrgTreeNode,
  type AgentRowActionHandlers,
} from "../components/agents/AgentListRows";
import { Button } from "@/components/ui/button";
import {
  Bot,
  Plus,
  List,
  GitBranch,
  LayoutGrid,
  SlidersHorizontal,
  Search,
  X,
} from "lucide-react";
import { AGENT_ROLE_LABELS, type Agent, type HeartbeatRun } from "@paperwork/shared";

const adapterLabels: Record<string, string> = {
  claude_local: "Claude",
  codex_local: "Codex",
  antigravity_local: "Antigravity",
  gemini_local: "Gemini",
  opencode_local: "OpenCode",
  commandcode_local: "Command Code",
  pi_local: "Pi",
  cursor: "Cursor",
  process: "Process",
  http: "HTTP",
};

const roleLabels = AGENT_ROLE_LABELS as Record<string, string>;

type ViewMode = "cards" | "list" | "org";

const CONTROL =
  "h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none transition-colors focus:border-primary placeholder:text-muted-foreground dark:border-white/[0.09] dark:bg-background dark:text-foreground dark:focus:border-primary dark:placeholder:text-muted-foreground";

const STATUS_ROUTES: Partial<Record<TelemetryStatusFilter, string>> = {
  all: "/agents/all",
  running: "/agents/active",
  attention: "/agents/error",
};

function statusFilterFromPath(pathSegment: string): TelemetryStatusFilter {
  if (pathSegment === "active") return "running";
  if (pathSegment === "paused" || pathSegment === "error") return "attention";
  return "all";
}

function filterOrgTree(nodes: OrgNode[], accept: (node: OrgNode) => boolean): OrgNode[] {
  return nodes.reduce<OrgNode[]>((acc, node) => {
    const reports = filterOrgTree(node.reports, accept);
    if (accept(node) || reports.length > 0) acc.push({ ...node, reports });
    return acc;
  }, []);
}

/** One cell of the 1-row fleet telemetry strip (Combo 1 obsidian + specular top border). */
function FleetCell({
  label,
  value,
  sub,
  dot,
  active,
  onClick,
}: {
  label: string;
  value: number;
  sub: string;
  dot: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex min-w-0 cursor-pointer flex-col gap-0.5 px-3.5 py-2.5 text-left transition-colors",
        "hover:bg-muted/50 dark:hover:bg-muted",
        active && "bg-muted/70 dark:bg-muted",
      )}
    >
      <span className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-muted-foreground">
        <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
        <span className="truncate">{label}</span>
      </span>
      <span className="truncate font-mono text-xl font-bold leading-tight tabular-nums text-foreground">{value}</span>
      <span className="truncate text-[11px] tabular-nums text-muted-foreground">{sub}</span>
    </button>
  );
}

export function Agents() {
  const { selectedCompanyId, canWrite = true, canAdmin = true } = useCompany();
  const { openNewAgent } = useDialog();
  const { setBreadcrumbs } = useBreadcrumbs();
  const toast = useOptionalToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { isMobile } = useSidebar();
  const [rowActionError, setRowActionError] = useState<string | null>(null);
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);

  const pathSegment = location.pathname.split("/").pop() ?? "all";
  const [statusFilter, setStatusFilter] = useState<TelemetryStatusFilter>(() =>
    statusFilterFromPath(pathSegment),
  );

  useEffect(() => {
    if (pathSegment === "active") setStatusFilter("running");
    else if (pathSegment === "paused" || pathSegment === "error") setStatusFilter("attention");
    else if (pathSegment === "all") setStatusFilter("all");
  }, [pathSegment]);

  const [view, setView] = useState<ViewMode>("cards");
  const effectiveView: ViewMode = isMobile && view === "org" ? "cards" : view;
  const [showTerminated, setShowTerminated] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [adapterFilter, setAdapterFilter] = useState("all");
  const [roleFilter, setRoleFilter] = useState("all");
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const isTyping = Boolean(
        target && (target.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName)),
      );
      if (isTyping) {
        if (event.key === "Escape" && target === searchInputRef.current) {
          searchInputRef.current?.blur();
        }
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const { data: agents, isLoading, error } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const { data: orgTree } = useQuery({
    queryKey: queryKeys.org(selectedCompanyId!),
    queryFn: () => agentsApi.org(selectedCompanyId!),
    enabled: !!selectedCompanyId && effectiveView === "org",
  });

  const { data: liveRuns } = useQuery({
    queryKey: queryKeys.liveRuns(selectedCompanyId!),
    queryFn: () => heartbeatsApi.liveRunsForCompany(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    refetchInterval: 15_000,
  });

  const { data: recentRuns } = useQuery({
    queryKey: [...queryKeys.heartbeats(selectedCompanyId!), "agents-telemetry"] as const,
    queryFn: () => heartbeatsApi.list(selectedCompanyId!, undefined, 120),
    enabled: !!selectedCompanyId,
    refetchInterval: 30_000,
  });

  const { data: telemetry } = useQuery({
    queryKey: [...queryKeys.dashboard(selectedCompanyId!), "telemetry", "24h"] as const,
    queryFn: () => dashboardApi.telemetry(selectedCompanyId!, "24h"),
    enabled: !!selectedCompanyId,
    refetchInterval: 30_000,
  });

  // Map agentId -> live run summary
  const liveRunByAgent = useMemo(() => {
    const map = new Map<string, AgentLiveRunSummary>();
    for (const r of liveRuns ?? []) {
      if (r.status !== "running" && r.status !== "queued") continue;
      const existing = map.get(r.agentId);
      if (existing) {
        existing.liveCount += 1;
        continue;
      }
      map.set(r.agentId, {
        runId: r.id,
        liveCount: 1,
        status: r.status,
        startedAt: r.startedAt,
        triggerDetail: r.triggerDetail,
        invocationSource: r.invocationSource,
        issueId: r.issueId ?? null,
      });
    }
    return map;
  }, [liveRuns]);

  const liveAgentIds = useMemo(() => new Set(liveRunByAgent.keys()), [liveRunByAgent]);

  // Group recent execution runs per agent (newest first)
  // Latest execution recency comes from run history, not heartbeat presence.
  const { recentRunsByAgent, latestExecutionByAgent } = useMemo(() => {
    const runsByAgent = new Map<string, HeartbeatRun[]>();
    const latestByAgent = new Map<string, Date | string>();
    for (const run of recentRuns ?? []) {
      const bucket = runsByAgent.get(run.agentId);
      if (bucket) bucket.push(run);
      else runsByAgent.set(run.agentId, [run]);
      if (!latestByAgent.has(run.agentId)) {
        latestByAgent.set(run.agentId, run.finishedAt ?? run.startedAt ?? run.createdAt);
      }
    }
    for (const [agentId, live] of liveRunByAgent) {
      if (live.startedAt) latestByAgent.set(agentId, live.startedAt);
    }
    return { recentRunsByAgent: runsByAgent, latestExecutionByAgent: latestByAgent };
  }, [recentRuns, liveRunByAgent]);

  // Map agentId -> 24h usage share from dashboard telemetry
  const usageShareByAgent = useMemo(() => {
    const map = new Map<string, AgentUsageSummary>();
    for (const share of telemetry?.agentShares ?? []) {
      if (!share.id) continue;
      map.set(share.id, {
        tokens: share.tokens,
        costCents: share.costCents,
        runs: share.runs,
        sharePct: share.sharePct,
      });
    }
    return map;
  }, [telemetry]);

  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents ?? []) map.set(a.id, a);
    return map;
  }, [agents]);

  const adapterOptions = useMemo(() => {
    const set = new Set<string>();
    for (const a of agents ?? []) set.add(a.adapterType);
    return Array.from(set).sort((a, b) =>
      (adapterLabels[a] ?? a).localeCompare(adapterLabels[b] ?? b),
    );
  }, [agents]);

  const roleOptions = useMemo(() => {
    const set = new Set<string>();
    for (const a of agents ?? []) set.add(a.role);
    return Array.from(set).sort((a, b) =>
      (roleLabels[a] ?? a).localeCompare(roleLabels[b] ?? b),
    );
  }, [agents]);

  const fleet = useMemo(() => {
    const list = (agents ?? []).filter((a) => showTerminated || a.status !== "terminated");
    const count = (status: string) => list.filter((a) => a.status === status).length;
    const running = count("running");
    const active = count("active") + running;
    const errors = count("error");
    const approvals = count("pending_approval");
    const paused = count("paused");
    return {
      total: list.length,
      active,
      running,
      errors,
      approvals,
      idle: count("idle"),
      paused,
      attention: errors + paused + approvals,
      live: liveRunByAgent.size,
    };
  }, [agents, showTerminated, liveRunByAgent]);

  useEffect(() => {
    setBreadcrumbs([{ label: "Agents" }]);
  }, [setBreadcrumbs]);

  const filtered = useMemo(
    () =>
      filterTelemetryAgents(agents ?? [], {
        status: statusFilter,
        query,
        adapter: adapterFilter,
        role: roleFilter,
        showTerminated,
        liveAgentIds,
        roleLabels,
        adapterLabels,
      }),
    [agents, statusFilter, query, adapterFilter, roleFilter, showTerminated, liveAgentIds],
  );

  const filteredIdSet = useMemo(() => new Set(filtered.map((a) => a.id)), [filtered]);

  const filteredOrg = useMemo(
    () => filterOrgTree(orgTree ?? [], (node) => filteredIdSet.has(node.id)),
    [orgTree, filteredIdSet],
  );

  const agentRowMutation = useMutation({
    mutationFn: async ({ agentId, action }: { agentId: string; action: "invoke" | "pause" | "resume" }) => {
      if (!canWrite || !selectedCompanyId) throw new Error("Write permission required");
      if (action === "invoke") return agentsApi.invoke(agentId, selectedCompanyId);
      if (action === "pause") return agentsApi.pause(agentId, selectedCompanyId);
      return agentsApi.resume(agentId, selectedCompanyId);
    },
    onMutate: ({ agentId }) => {
      setRowActionError(null);
      setBusyAgentId(agentId);
    },
    onSuccess: (data, { agentId, action }) => {
      if (selectedCompanyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(selectedCompanyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.org(selectedCompanyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.liveRuns(selectedCompanyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(selectedCompanyId) });
      }
      const target = agentMap.get(agentId);
      const label = target?.name ?? agentId;
      const runId = action === "invoke" && data && typeof data === "object" && "id" in data ? String((data as HeartbeatRun).id) : null;
      const title = action === "invoke" ? `${label} 실행 요청됨` : action === "pause" ? `${label} 일시정지됨` : `${label} 재개됨`;
      toast?.pushToast({
        title,
        tone: "success",
        action: runId && target ? { label: "실행 열기", href: `/agents/${agentRouteRef(target)}/runs/${runId}` } : undefined,
      });
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : "에이전트 작업에 실패했습니다.";
      setRowActionError(msg);
      toast?.pushToast({ title: "작업 실패", body: msg, tone: "error" });
    },
    onSettled: () => setBusyAgentId(null),
  });

  const rowActions: AgentRowActionHandlers = useMemo(
    () => ({
      canWrite,
      busyAgentId,
      onRun: (agentId) => { if (canWrite) agentRowMutation.mutate({ agentId, action: "invoke" }); },
      onPause: (agentId) => { if (canWrite) agentRowMutation.mutate({ agentId, action: "pause" }); },
      onResume: (agentId) => { if (canWrite) agentRowMutation.mutate({ agentId, action: "resume" }); },
      onOpenLiveRun: (href) => navigate(href),
    }),
    [canWrite, busyAgentId, agentRowMutation, navigate],
  );

  if (!selectedCompanyId) {
    return <EmptyState icon={Bot} message="Select a company to view agents." />;
  }

  if (isLoading) {
    return <PageSkeleton variant="list" />;
  }

  const handleStatusSelect = (next: TelemetryStatusFilter) => {
    setStatusFilter(next);
    const route = STATUS_ROUTES[next];
    if (route) {
      navigate(route);
    }
  };

  const activeExtraFilterCount =
    (showTerminated ? 1 : 0) +
    (adapterFilter !== "all" ? 1 : 0) +
    (roleFilter !== "all" ? 1 : 0);

  const hasActiveFilters =
    statusFilter !== "all" ||
    query.trim() !== "" ||
    adapterFilter !== "all" ||
    roleFilter !== "all" ||
    showTerminated;

  const resetAllFilters = () => {
    setQuery("");
    setAdapterFilter("all");
    setRoleFilter("all");
    setShowTerminated(false);
    setFiltersOpen(false);
    if (statusFilter !== "all") {
      handleStatusSelect("all");
    }
  };

  return (
    <div className="mx-auto w-full space-y-4 tabular-nums">
      {/* 1-row 4-column fleet telemetry strip */}
      <section
        aria-label="Fleet telemetry"
        className="tactile-card grid grid-cols-2 divide-x divide-slate-200/80 overflow-hidden rounded-[12px] lg:grid-cols-4 dark:divide-white/[0.07]"
      >
        <FleetCell
          label="전체 에이전트"
          value={fleet.total}
          dot="bg-blue-500 dark:bg-primary"
          sub={`실행 중 ${fleet.live} · 일시정지 ${fleet.paused}`}
          active={statusFilter === "all"}
          onClick={() => handleStatusSelect("all")}
        />
        <FleetCell
          label="실행 중 / 활성"
          value={fleet.active}
          dot={cn(
            "bg-emerald-700 dark:bg-emerald-300",
            (fleet.running > 0 || fleet.live > 0) && "animate-pulse",
          )}
          sub={`실행 중 ${fleet.running} · 활성 ${Math.max(0, fleet.active - fleet.running)}`}
          active={statusFilter === "running"}
          onClick={() => handleStatusSelect("running")}
        />
        <FleetCell
          label="대기"
          value={fleet.idle}
          dot="bg-amber-500 dark:bg-amber-400"
          sub={`대기 중 ${fleet.idle}`}
          active={statusFilter === "idle"}
          onClick={() => handleStatusSelect("idle")}
        />
        <FleetCell
          label="오류 / 일시정지"
          value={fleet.attention}
          dot={
            fleet.errors > 0
              ? "bg-rose-500 dark:bg-rose-400"
              : fleet.attention > 0
                ? "bg-amber-500 dark:bg-amber-400"
                : "bg-slate-400 dark:bg-slate-500"
          }
          sub={`오류 ${fleet.errors} · 일시정지 ${fleet.paused} · 승인 ${fleet.approvals}`}
          active={statusFilter === "attention"}
          onClick={() => handleStatusSelect("attention")}
        />
      </section>

      {/* Widescreen primary toolbar: search + adapter/role filters + view toggle + new agent */}
      <div className="tactile-card flex min-h-10 h-auto flex-wrap gap-y-2 py-1.5 sm:h-10 sm:flex-nowrap sm:py-0 items-center justify-between gap-2 rounded-[12px] px-2.5">
        <div className="flex min-w-24 flex-1 flex-wrap items-center gap-2 sm:min-w-0">
          {/* Search input */}
          <label className="relative flex basis-full min-w-0 max-w-xs items-center sm:basis-auto sm:min-w-[180px] sm:flex-1">
            <Search
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
              aria-hidden
            />
            <input
              ref={searchInputRef}
              type="search"
              aria-label="에이전트 검색"
              placeholder="이름, 역할, 어댑터, 모델 검색 (/)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className={cn(CONTROL, "w-full pl-8")}
            />
          </label>

          {/* Adapter filter */}
          <select
            aria-label="어댑터 필터"
            value={adapterFilter}
            onChange={(e) => setAdapterFilter(e.target.value)}
            className={cn(CONTROL, "hidden sm:block")}
          >
            <option value="all">전체 어댑터</option>
            {adapterOptions.map((adapter) => (
              <option key={adapter} value={adapter}>
                {adapterLabels[adapter] ?? adapter}
              </option>
            ))}
          </select>

          {/* Role filter */}
          <select
            aria-label="역할 필터"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
            className={cn(CONTROL, "hidden md:block")}
          >
            <option value="all">전체 역할</option>
            {roleOptions.map((role) => (
              <option key={role} value={role}>
                {roleLabels[role] ?? role}
              </option>
            ))}
          </select>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetAllFilters}
              className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-blue-500/30 bg-blue-500/10 px-2.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-500/15 dark:border-primary/35 dark:bg-primary/15 dark:text-primary dark:hover:bg-primary/25"
            >
              <X className="h-3 w-3" />
              필터 초기화
            </button>
          )}

          <span className="hidden text-[11px] text-muted-foreground xl:inline dark:text-muted-foreground">
            표시{" "}
            <span className="font-mono font-semibold text-foreground">
              {filtered.length}
            </span>
            명
          </span>
        </div>

        {/* Right controls: extra filters + view toggle + New Agent */}
        <div className="flex shrink-0 basis-full items-center justify-end gap-1.5 sm:basis-auto sm:justify-start">
          <div className="relative">
            <button
              type="button"
              className={cn(
                "flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs transition-colors dark:border-white/[0.09] dark:bg-background",
                filtersOpen || activeExtraFilterCount > 0
                  ? "text-foreground dark:bg-muted dark:text-foreground"
                  : "text-muted-foreground hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground",
              )}
              aria-expanded={filtersOpen}
              aria-label="에이전트 필터 옵션"
              onClick={() => setFiltersOpen(!filtersOpen)}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">옵션</span>
              {activeExtraFilterCount > 0 && (
                <span className="rounded bg-blue-500/15 px-1 font-mono text-[10px] tabular-nums text-blue-600 dark:bg-primary/20 dark:text-primary">
                  {activeExtraFilterCount}
                </span>
              )}
            </button>
            {filtersOpen && (
              <div className="tactile-card absolute right-0 top-full z-50 mt-1.5 w-56 rounded-[12px] p-1.5 shadow-lg">
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground hover:bg-muted dark:text-foreground dark:hover:bg-white/[0.06]"
                  onClick={() => setShowTerminated(!showTerminated)}
                >
                  <span
                    className={cn(
                      "flex h-3.5 w-3.5 items-center justify-center rounded-sm border border-border dark:border-white/20",
                      showTerminated && "bg-foreground dark:bg-emerald-300 dark:border-emerald-300",
                    )}
                  >
                    {showTerminated && (
                      <span className="text-[10px] leading-none text-background">
                        ✓
                      </span>
                    )}
                  </span>
                  종료된 에이전트 포함
                </button>
                {(adapterFilter !== "all" || roleFilter !== "all" || query.trim() !== "") && (
                  <button
                    type="button"
                    className="mt-1 flex w-full items-center justify-center rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground dark:border-white/[0.08] dark:text-muted-foreground dark:hover:bg-white/[0.06]"
                    onClick={() => {
                      setAdapterFilter("all");
                      setRoleFilter("all");
                      setQuery("");
                      setFiltersOpen(false);
                    }}
                  >
                    검색/필터 초기화
                  </button>
                )}
              </div>
            )}
          </div>

          {/* View toggle: 텔레메트리 카드 (default) ↔ 목록 ↔ 조직도 */}
          <div
            role="group"
            aria-label="보기 전환"
            className="flex items-center overflow-hidden rounded-lg border border-border bg-muted/40 p-0.5 dark:border-white/[0.08] dark:bg-background"
          >
            <button
              type="button"
              aria-label="텔레메트리 카드 보기"
              aria-pressed={effectiveView === "cards"}
              className={cn(
                "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors",
                effectiveView === "cards"
                  ? "bg-background text-foreground shadow-xs dark:bg-muted dark:text-emerald-300"
                  : "text-muted-foreground hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground",
              )}
              onClick={() => setView("cards")}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">텔레메트리 카드</span>
            </button>
            <button
              type="button"
              aria-label="목록 보기"
              aria-pressed={effectiveView === "list"}
              className={cn(
                "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors",
                effectiveView === "list"
                  ? "bg-background text-foreground shadow-xs dark:bg-muted dark:text-foreground"
                  : "text-muted-foreground hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground",
              )}
              onClick={() => setView("list")}
            >
              <List className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">목록</span>
            </button>
            {!isMobile && (
              <button
                type="button"
                aria-label="조직도 보기"
                aria-pressed={effectiveView === "org"}
                className={cn(
                  "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors",
                  effectiveView === "org"
                    ? "bg-background text-foreground shadow-xs dark:bg-muted dark:text-foreground"
                    : "text-muted-foreground hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground",
                )}
                onClick={() => setView("org")}
              >
                <GitBranch className="h-3.5 w-3.5" />
                <span className="hidden xl:inline">조직도</span>
              </button>
            )}
          </div>

          <Button
            size="sm"
            variant="outline"
            disabled={!canAdmin}
            title={!canAdmin ? "Admin or owner role required to hire agents" : undefined}
            onClick={() => {
              if (!canAdmin) return;
              openNewAgent();
            }}
            className="h-8 border-transparent bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            New Agent
          </Button>
        </div>
      </div>

      {error && <p className="text-sm text-destructive" role="alert">{error.message}</p>}
      {rowActionError && <p className="text-sm text-destructive" role="alert">{rowActionError}</p>}

      {agents && agents.length === 0 && (
        <EmptyState
          icon={Bot}
          message={
            canAdmin
              ? "Create your first agent to get started."
              : "No agents yet. Admin or owner role required to hire agents."
          }
          action={canAdmin ? "New Agent" : undefined}
          onAction={canAdmin ? openNewAgent : undefined}
        />
      )}

      {/* Wide 2–3 column Agent Telemetry Card Grid (Primary Reading Zone) */}
      {effectiveView === "cards" && filtered.length > 0 && (
        <section
          aria-label="에이전트 텔레메트리 카드"
          className={cn(
            "grid gap-4",
            filtered.length === 1
              ? "grid-cols-1 max-w-2xl"
              : "grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3",
          )}
        >
          {filtered.map((agent) => {
            const ref = agentRouteRef(agent);
            const live = liveRunByAgent.get(agent.id);
            return (
              <AgentTelemetryCard
                key={agent.id}
                agent={agent}
                roleLabel={roleLabels[agent.role] ?? agent.role}
                adapterLabel={adapterLabels[agent.adapterType] ?? agent.adapterType}
                detailHref={agentUrl(agent)}
                liveRun={live}
                liveRunHref={live ? `/agents/${ref}/runs/${live.runId}` : undefined}
                recentRuns={recentRunsByAgent.get(agent.id) ?? []}
                usageShare={usageShareByAgent.get(agent.id) ?? null}
              />
            );
          })}
        </section>
      )}

      {effectiveView === "cards" && agents && agents.length > 0 && filtered.length === 0 && (
        <div className="tactile-card rounded-[12px] border-dashed py-10 text-center text-sm text-slate-500 dark:text-muted-foreground">
          선택한 필터에 해당하는 에이전트가 없습니다.
        </div>
      )}

      {/* Compact List view */}
      {effectiveView === "list" && filtered.length > 0 && (
        <div className="tactile-card overflow-hidden rounded-[12px] divide-y divide-slate-200/75 dark:divide-white/[0.065]">
          {filtered.map((agent) => (
            <AgentRow
              key={agent.id}
              agentId={agent.id}
              to={agentUrl(agent)}
              name={agent.name}
              sub={`${roleLabels[agent.role] ?? agent.role}${agent.title ? ` - ${agent.title}` : ""}`}
              dot={agentStatusDot[agent.status] ?? agentStatusDotDefault}
              adapter={adapterLabels[agent.adapterType] ?? agent.adapterType}
              executionAt={latestExecutionByAgent.get(agent.id) ?? null}
              status={agent.status}
              live={liveRunByAgent.get(agent.id)}
              agentRef={agentRouteRef(agent)}
              actions={rowActions}
            />
          ))}
        </div>
      )}

      {effectiveView === "list" && agents && agents.length > 0 && filtered.length === 0 && (
        <p className="tactile-card rounded-[12px] border-dashed py-10 text-center text-sm text-slate-500 dark:text-muted-foreground">
          선택한 필터에 해당하는 에이전트가 없습니다.
        </p>
      )}

      {/* Org chart view */}
      {effectiveView === "org" && filteredOrg.length > 0 && (
        <div className="tactile-card overflow-hidden rounded-[12px] divide-y divide-slate-200/75 dark:divide-white/[0.065]">
          {filteredOrg.map((node) => (
            <OrgTreeNode
              key={node.id}
              node={node}
              depth={0}
              agentMap={agentMap}
              liveRunByAgent={liveRunByAgent}
              latestExecutionByAgent={latestExecutionByAgent}
              roleLabels={roleLabels}
              adapterLabels={adapterLabels}
              actions={rowActions}
            />
          ))}
        </div>
      )}

      {effectiveView === "org" && orgTree && orgTree.length > 0 && filteredOrg.length === 0 && (
        <p className="tactile-card rounded-[12px] border-dashed py-10 text-center text-sm text-slate-500 dark:text-muted-foreground">
          선택한 필터에 해당하는 에이전트가 없습니다.
        </p>
      )}

      {effectiveView === "org" && orgTree && orgTree.length === 0 && (
        <p className="tactile-card rounded-[12px] border-dashed py-10 text-center text-sm text-slate-500 dark:text-muted-foreground">
          정의된 조직 계층 구조가 없습니다.
        </p>
      )}
    </div>
  );
}
