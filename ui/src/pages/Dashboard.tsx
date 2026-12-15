import { useEffect, useMemo, type KeyboardEvent } from "react";
import { Link } from "@/lib/router";
import { useInRouterContext } from "react-router-dom";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Activity, BarChart3, Bot, ClipboardList, LayoutDashboard, Radio, Rocket } from "lucide-react";
import { dashboardApi, type DashboardTelemetryWindow } from "../api/dashboard";
import { costsApi } from "../api/costs";
import { ACTIVE_ISSUE_STATUS_FILTER, issuesApi } from "../api/issues";
import { missionsApi } from "../api/missions";
import { agentsApi } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { useDialog } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { formatTokens } from "../lib/utils";
import { timeAgo } from "../lib/timeAgo";
import { usePersistedCollapsible, usePersistedCompanyValue } from "../hooks/usePersistedCollapsible";
import { EmptyState } from "../components/EmptyState";
import { EMPTY_STATE_PRESETS } from "../components/onboarding/empty-state-presets";
import { StatusIcon } from "../components/StatusIcon";
import { PriorityIcon } from "../components/PriorityIcon";
import { StatusBadge } from "../components/StatusBadge";
import { Identity } from "../components/Identity";
import { HarnessDiagnosisCard } from "../components/HarnessDiagnosisCard";
import { HarnessProposalsCard } from "../components/HarnessProposalsCard";
import { ActionRequiredStrip } from "../components/ActionRequiredStrip";
import { DashboardCommandHeader, type CommandKpis } from "../components/DashboardCommandHeader";
import { DashboardSetupBanner } from "../components/onboarding/SidebarSetupProgress";
import { DashboardCollapsibleSection } from "../components/dashboard/DashboardCollapsibleSection";
import { RadialVelocityGauge } from "../components/dashboard/RadialVelocityGauge";
import { ApiCreditUsagePanel } from "../components/dashboard/ApiCreditUsagePanel";
import { HealthAndQuotaPanel } from "../components/dashboard/HealthAndQuotaPanel";
import { TokenFlowChart } from "../components/dashboard/TokenFlowChart";
import { UsageTreemap } from "../components/dashboard/UsageTreemap";
import { LiveSessionsTable, type LiveSessionRow } from "../components/dashboard/LiveSessionsTable";
import { DgateMonitorPanel } from "../components/dashboard/DgateMonitorPanel";
import { PageSkeleton } from "../components/PageSkeleton";
import type { Issue } from "@paperwork/shared";

const DASHBOARD_SECTIONS = ["telemetry", "flow", "live", "recent"] as const;
const TELEMETRY_WINDOWS: readonly DashboardTelemetryWindow[] = ["10m", "1h", "6h", "24h"];
const BOTTOM_TABS = ["sessions", "dgate"] as const;
type BottomTab = (typeof BOTTOM_TABS)[number];

const CARD_LIST_CLASS = "tactile-card min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-card text-card-foreground divide-y divide-border shadow-xs";
const CARD_ROW_CLASS = "block cursor-pointer px-4 py-3 text-sm text-inherit no-underline transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
const TAB_BASE_CLASS = "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function getRecentIssues(issues: Issue[]): Issue[] {
  return [...issues].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
}

export function Dashboard() {
  const { selectedCompanyId, companies } = useCompany();
  const { openOnboarding } = useDialog();
  const { setBreadcrumbs } = useBreadcrumbs();
  const inRouter = useInRouterContext();

  const [telemetryWindow, setTelemetryWindow] = usePersistedCompanyValue<DashboardTelemetryWindow>(
    selectedCompanyId, "dashboard.telemetryWindow", "6h", TELEMETRY_WINDOWS,
  );
  const [bottomTab, setBottomTab] = usePersistedCompanyValue<BottomTab>(
    selectedCompanyId, "dashboard.bottomTab", "sessions", BOTTOM_TABS,
  );
  const sections = usePersistedCollapsible(selectedCompanyId, "dashboard", DASHBOARD_SECTIONS);

  useEffect(() => { setBreadcrumbs([{ label: "Dashboard" }]); }, [setBreadcrumbs]);

  const enabled = !!selectedCompanyId;
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled, placeholderData: keepPreviousData,
  });
  const { data, isLoading, error } = useQuery({
    queryKey: queryKeys.dashboard(selectedCompanyId!),
    queryFn: () => dashboardApi.summary(selectedCompanyId!),
    enabled, placeholderData: keepPreviousData,
  });
  const { data: issues } = useQuery({
    queryKey: queryKeys.issues.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }),
    queryFn: () => issuesApi.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }),
    enabled, placeholderData: keepPreviousData,
  });
  const { data: missions } = useQuery({
    queryKey: queryKeys.missions.list(selectedCompanyId!),
    queryFn: () => missionsApi.list(selectedCompanyId!),
    enabled, placeholderData: keepPreviousData,
  });
  const { data: telemetry, isLoading: telemetryLoading } = useQuery({
    queryKey: ["dashboard", selectedCompanyId, "telemetry", telemetryWindow],
    queryFn: () => dashboardApi.telemetry(selectedCompanyId!, telemetryWindow),
    enabled, refetchInterval: 15_000, placeholderData: keepPreviousData,
  });
  const { data: dgate, isLoading: dgateLoading } = useQuery({
    queryKey: ["dashboard", selectedCompanyId, "dgate"],
    queryFn: () => dashboardApi.dgate(selectedCompanyId!),
    enabled, refetchInterval: 10_000, placeholderData: keepPreviousData,
  });
  const { data: quotaWindows, isLoading: quotasLoading } = useQuery({
    queryKey: queryKeys.usageQuotaWindows(selectedCompanyId!),
    queryFn: () => costsApi.quotaWindows(selectedCompanyId!),
    enabled, staleTime: 60_000,
  });

  const recentIssues = useMemo(() => (issues ? getRecentIssues(issues) : []), [issues]);
  const recentMissions = useMemo(
    () => [...(missions ?? [])].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, 5),
    [missions],
  );
  const issueById = useMemo(() => new Map((issues ?? []).map((issue): [string, Issue] => [issue.id, issue])), [issues]);
  const liveSessionRows = useMemo<LiveSessionRow[]>(
    () => (telemetry?.liveSessions ?? []).map((session) => ({ ...session, issueTitle: session.issueId ? issueById.get(session.issueId)?.title ?? null : null })),
    [telemetry?.liveSessions, issueById],
  );
  const activeSessionCount = useMemo(
    () => liveSessionRows.filter((s) => ["running", "queued", "in_progress", "active"].includes(s.status.toLowerCase())).length,
    [liveSessionRows],
  );
  const cp = dgate?.summary ?? dgate?.snapshot?.summary;
  const controlPlaneActiveWorkers = cp?.activeRuns ?? cp?.runningWorkers ?? dgate?.snapshot?.mapped_count ?? 0;
  const controlPlanePendingGates =
    cp?.pendingGates ?? ((cp?.pendingApprovals ?? 0) + (cp?.pendingDecisions ?? 0) + (cp?.pendingWorktreeProposals ?? 0) + (cp?.openBudgetIncidents ?? 0));
  const agentNameById = useMemo(() => new Map((agents ?? []).map((a): [string, string] => [a.id, a.name])), [agents]);

  const commandKpis = useMemo<CommandKpis | undefined>(() => {
    if (!data) return undefined;
    return {
      runningAgents: data.agents?.running ?? 0,
      enabledAgents: (data.agents?.active ?? 0) + (data.agents?.running ?? 0) + (data.agents?.paused ?? 0) + (data.agents?.error ?? 0),
      inProgressTasks: data.tasks?.inProgress ?? 0,
      blockedTasks: data.tasks?.blocked ?? 0,
      activeMissions: (missions ?? []).filter((m) => m.status === "active").length,
      monthSpendCents: data.costs?.monthSpendCents ?? 0,
      monthBudgetCents: data.costs?.monthBudgetCents ?? 0,
      waitCount: (data.pendingApprovals ?? 0) + (data.budgets?.pendingApprovals ?? 0),
    };
  }, [data, missions]);

  const handleBottomTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setBottomTab(bottomTab === "sessions" ? "dgate" : "sessions");
    }
  };

  if (!selectedCompanyId) {
    return companies.length === 0
      ? <EmptyState icon={LayoutDashboard} {...EMPTY_STATE_PRESETS.dashboardNoCompany} actionIcon={Rocket} onAction={openOnboarding} />
      : <EmptyState icon={LayoutDashboard} {...EMPTY_STATE_PRESETS.dashboardSelectCompany} />;
  }

  if (isLoading) return <PageSkeleton variant="dashboard" />;

  const hasNoAgents = agents !== undefined && agents.length === 0;
  const activeWorkers = telemetry?.host?.activeRuns ?? data?.agents?.running ?? 0;

  return (
    <div className="min-w-0 max-w-full space-y-4 overflow-x-clip tabular-nums">
      {error && <p className="text-sm text-destructive" role="alert">{error.message}</p>}

      {hasNoAgents && (
        <div role="status" aria-live="polite" className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-3 rounded-md border border-[var(--pw-amber)]/35 bg-[var(--pw-amber-soft)] px-4 py-3">
          <div className="flex items-center gap-2.5">
            <Bot className="size-4 shrink-0 text-[var(--pw-amber)]" aria-hidden="true" />
            <p className="text-sm text-foreground">You have no agents.</p>
          </div>
          <button
            type="button"
            onClick={() => openOnboarding({ initialStep: 2, companyId: selectedCompanyId })}
            className="shrink-0 cursor-pointer rounded-sm text-sm font-medium text-primary underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Create one here
          </button>
        </div>
      )}

      {data && (
        <>
          <DashboardCommandHeader companyId={selectedCompanyId} kpis={commandKpis} allCollapsed={sections.allCollapsed} collapsedCount={sections.collapsedCount} totalSections={DASHBOARD_SECTIONS.length} onExpandAll={sections.expandAll} onCollapseAll={sections.collapseAll} />
          {inRouter && <DashboardSetupBanner />}
          <ActionRequiredStrip data={data} agents={agents} issues={issues} />

          <DashboardCollapsibleSection
            id="telemetry" className="min-w-0 max-w-full"
            title="실시간 텔레메트리 · 시스템 상태"
            subtitle="처리 속도 · 호스트 · 공급자 쿼터"
            icon={<Activity className="size-3.5" />}
            collapsed={sections.isCollapsed("telemetry")}
            onToggle={() => sections.toggle("telemetry")}
            collapsedSummary={`${formatTokens(telemetry?.velocity.tokensPerHour ?? 0)}/h · 가동 ${activeWorkers} · ${telemetryWindow}`}
          >
            <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 lg:grid-cols-12" data-testid="dashboard-1top-row1">
              <RadialVelocityGauge
                className="min-w-0 lg:col-span-4"
                tokensPerHour={telemetry?.velocity.tokensPerHour ?? 0}
                peakTokensPerHour={telemetry?.velocity.peakTokensPerHour ?? 0}
                totalTokens={telemetry?.velocity.totalTokens ?? 0}
                avgTokensPerBucket={telemetry?.velocity.avgTokensPerBucket ?? 0}
                activeWorkers={activeWorkers}
                hostLabel={telemetry?.host.hostname ?? null}
                loading={telemetryLoading && !telemetry}
              />
              <HealthAndQuotaPanel
                className="min-w-0 lg:col-span-8"
                window={telemetryWindow}
                onWindowChange={setTelemetryWindow}
                host={telemetry?.host ?? null}
                dgate={dgate ?? null}
                quotas={quotaWindows}
                loading={telemetryLoading && !telemetry}
                quotasLoading={quotasLoading && !quotaWindows}
              />
            </div>
            <ApiCreditUsagePanel companyId={selectedCompanyId!} dashboardCosts={data.costs} quotas={quotaWindows} quotasLoading={quotasLoading && !quotaWindows} />
          </DashboardCollapsibleSection>

          <DashboardCollapsibleSection
            id="flow" className="min-w-0 max-w-full"
            title="토큰 흐름 · 사용량 분포"
            subtitle="모델별 추이 · 프로젝트/에이전트 비중"
            icon={<BarChart3 className="size-3.5" />}
            collapsed={sections.isCollapsed("flow")}
            onToggle={() => sections.toggle("flow")}
            collapsedSummary={`총 ${formatTokens(telemetry?.velocity.totalTokens ?? 0)} · 모델 ${(telemetry?.models ?? []).length}개 · ${telemetryWindow}`}
          >
            <div className="grid min-w-0 max-w-full grid-cols-1 gap-4 lg:grid-cols-12" data-testid="dashboard-1top-row2">
              <TokenFlowChart
                className="min-w-0 lg:col-span-8"
                buckets={telemetry?.buckets ?? []}
                models={telemetry?.models ?? []}
                avgTokensPerBucket={telemetry?.velocity.avgTokensPerBucket ?? 0}
                window={telemetryWindow}
                loading={telemetryLoading && !telemetry}
              />
              <UsageTreemap
                className="min-w-0 lg:col-span-4"
                projectShares={telemetry?.projectShares ?? []}
                agentShares={telemetry?.agentShares ?? []}
                loading={telemetryLoading && !telemetry}
              />
            </div>
          </DashboardCollapsibleSection>

          <DashboardCollapsibleSection
            id="live" className="min-w-0 max-w-full"
            title="실시간 세션 · 내부 통제 관제"
            subtitle="활성 실행 · Dgate 실행 규칙"
            icon={<Radio className="size-3.5" />}
            collapsed={sections.isCollapsed("live")}
            onToggle={() => sections.toggle("live")}
            collapsedSummary={`세션 ${activeSessionCount}/${liveSessionRows.length} · 워커 ${controlPlaneActiveWorkers}${controlPlanePendingGates > 0 ? ` · 게이트 ${controlPlanePendingGates}` : ""}`}
          >
            <div className="min-w-0 max-w-full space-y-2 overflow-x-clip" data-testid="dashboard-1top-row3" aria-label="실시간 세션 및 내부 통제 관제">
              <div role="tablist" aria-label="실시간 모니터링 탭" className="tactile-card inline-flex max-w-full flex-wrap items-center gap-1 rounded-[10px] border border-border bg-muted p-1">
                <button
                  type="button" role="tab" aria-selected={bottomTab === "sessions"}
                  onClick={() => setBottomTab("sessions")} onKeyDown={handleBottomTabKeyDown}
                  className={`${TAB_BASE_CLASS} ${bottomTab === "sessions" ? "bg-card text-foreground shadow-xs ring-1 ring-[var(--pw-emerald)]/40" : "text-muted-foreground hover:text-foreground"}`}
                >
                  <span>실행 중인 세션</span>
                  <span className="rounded-full border border-[var(--pw-emerald)]/35 bg-[var(--pw-lime-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--pw-emerald)] tabular-nums">
                    {activeSessionCount}/{liveSessionRows.length}
                  </span>
                </button>
                <button
                  type="button" role="tab" aria-selected={bottomTab === "dgate"}
                  onClick={() => setBottomTab("dgate")} onKeyDown={handleBottomTabKeyDown}
                  className={`${TAB_BASE_CLASS} ${bottomTab === "dgate" ? "bg-card text-foreground shadow-xs ring-1 ring-[var(--pw-cobalt)]/45" : "text-muted-foreground hover:text-foreground"}`}
                >
                  <span aria-hidden="true" className={`size-2 rounded-full ${controlPlanePendingGates > 0 ? "bg-[var(--pw-amber)]" : "bg-[var(--pw-emerald)]"}`} />
                  <span>내부 통제 · 실행 관제</span>
                  <span className="rounded-full border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                    {controlPlanePendingGates > 0 ? `${controlPlaneActiveWorkers} active · ${controlPlanePendingGates} gate` : `${controlPlaneActiveWorkers} active`}
                  </span>
                </button>
              </div>
              {bottomTab === "sessions" ? (
                <LiveSessionsTable sessions={liveSessionRows} loading={telemetryLoading && !telemetry} />
              ) : (
                <DgateMonitorPanel dgate={dgate ?? null} loading={dgateLoading && !dgate} />
              )}
            </div>
          </DashboardCollapsibleSection>
        </>
      )}

      <HarnessDiagnosisCard companyId={selectedCompanyId} />
      <HarnessProposalsCard companyId={selectedCompanyId} />

      {data && (
        <DashboardCollapsibleSection
          id="recent" className="min-w-0 max-w-full"
          title="최근 미션 · 최근 작업"
          subtitle="활성 미션 및 최근 갱신 이슈"
          icon={<ClipboardList className="size-3.5" />}
          collapsed={sections.isCollapsed("recent")}
          onToggle={() => sections.toggle("recent")}
          collapsedSummary={`미션 ${recentMissions.length} · 작업 ${recentIssues.length}`}
        >
          <div className="grid min-w-0 max-w-full gap-4 md:grid-cols-2">
            {missions && missions.length > 0 && (
              <div className="min-w-0">
                <h3 className="mb-3 text-[11px] font-semibold uppercase text-muted-foreground">최근 미션</h3>
                <div className={CARD_LIST_CLASS}>
                  {recentMissions.map((mission) => (
                    <Link key={mission.id} to={`/missions/${mission.id}`} className={CARD_ROW_CLASS}>
                      <div className="flex min-w-0 items-center gap-3">
                        <Rocket className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="flex-1 truncate">{mission.title}</span>
                        <StatusBadge status={mission.status} />
                      </div>
                    </Link>
                  ))}
                </div>
              </div>
            )}

            <div className="min-w-0">
              <h3 className="mb-3 text-[11px] font-semibold uppercase text-muted-foreground">최근 작업</h3>
              {recentIssues.length === 0 ? (
                <div className="tactile-card rounded-xl border border-border bg-card p-4 shadow-xs">
                  <p className="text-sm text-muted-foreground">아직 작업이 없습니다.</p>
                </div>
              ) : (
                <div className={CARD_LIST_CLASS}>
                  {recentIssues.slice(0, 10).map((issue) => (
                    <Link key={issue.id} to={`/issues/${issue.identifier ?? issue.id}`} className={CARD_ROW_CLASS}>
                      <div className="flex min-w-0 items-start gap-2 sm:items-center sm:gap-3">
                        <span className="shrink-0 sm:hidden"><StatusIcon status={issue.status} /></span>
                        <span className="flex min-w-0 flex-1 flex-col gap-1 sm:contents">
                          <span className="line-clamp-2 text-sm sm:order-2 sm:min-w-0 sm:flex-1 sm:line-clamp-none sm:truncate">{issue.title}</span>
                          <span className="flex min-w-0 flex-wrap items-center gap-2 sm:order-1 sm:shrink-0 sm:flex-nowrap">
                            <span className="hidden sm:inline-flex"><PriorityIcon priority={issue.priority} /></span>
                            <span className="hidden sm:inline-flex"><StatusIcon status={issue.status} /></span>
                            <span className="font-mono text-xs text-muted-foreground">{issue.identifier ?? issue.id.slice(0, 8)}</span>
                            {issue.assigneeAgentId && agentNameById.get(issue.assigneeAgentId) && (
                              <span className="hidden sm:inline-flex"><Identity name={agentNameById.get(issue.assigneeAgentId)!} size="sm" /></span>
                            )}
                            <span className="text-xs text-muted-foreground sm:hidden">&middot;</span>
                            <span className="shrink-0 text-xs text-muted-foreground sm:order-last">{timeAgo(issue.updatedAt)}</span>
                          </span>
                        </span>
                      </div>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </div>
        </DashboardCollapsibleSection>
      )}
    </div>
  );
}
