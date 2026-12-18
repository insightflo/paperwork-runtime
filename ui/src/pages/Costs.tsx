import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronRight, Coins, DollarSign, Download, Lock, ReceiptText } from "lucide-react";
import { BillerSpendCard } from "../components/BillerSpendCard";
import { BudgetIncidentCard } from "../components/BudgetIncidentCard";
import { BudgetPolicyCard } from "../components/BudgetPolicyCard";
import { BudgetAlertBar } from "../components/costs/BudgetAlertBar";
import { CockpitCard, FinanceSummaryCard, MetricTile, TelemetryCell } from "../components/costs/CostsCards";
import {
  buildActiveCsvExport,
  buildUsageTabItems,
  currentWeekRange,
  MiniBar,
  NO_COMPANY,
  parseCostsTab,
  TACTILE_CARD_CLASS,
  type CostsMainTab,
} from "../components/costs/costsShared";
import { useCostsData } from "../components/costs/useCostsData";
import { EmptyState } from "../components/EmptyState";
import { FinanceBillerCard } from "../components/FinanceBillerCard";
import { FinanceKindCard } from "../components/FinanceKindCard";
import { FinanceTimelineCard } from "../components/FinanceTimelineCard";
import { Identity } from "../components/Identity";
import { PageSkeleton } from "../components/PageSkeleton";
import { PageTabBar } from "../components/PageTabBar";
import { ProviderQuotaCard } from "../components/ProviderQuotaCard";
import { ProviderOutcomesCard } from "../components/ProviderOutcomesCard";
import { StatusBadge } from "../components/StatusBadge";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useDateRange, PRESET_KEYS, PRESET_LABELS } from "../hooks/useDateRange";
import { downloadCsv } from "../lib/csvExport";
import { billingTypeDisplayName, cn, formatCents, formatTokens, providerDisplayName } from "../lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

function replaceCostsTabInUrl(tab: CostsMainTab): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  if (tab === "overview") params.delete("tab");
  else params.set("tab", tab);
  const query = params.toString();
  const nextUrl = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl === currentUrl) return;
  try {
    window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
}

export function Costs() {
  const { selectedCompanyId, canAdmin = true, currentRole } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();

  const [mainTab, setMainTab] = useState<CostsMainTab>(() =>
    typeof window !== "undefined" ? parseCostsTab(window.location.search) : "overview",
  );
  const [activeProvider, setActiveProvider] = useState("all");
  const [activeBiller, setActiveBiller] = useState("all");

  const handleMainTabChange = useCallback((next: CostsMainTab) => {
    setMainTab(next);
    replaceCostsTabInUrl(next);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => setMainTab(parseCostsTab(window.location.search));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const {
    preset,
    setPreset,
    customFrom,
    setCustomFrom,
    customTo,
    setCustomTo,
    from,
    to,
    customReady,
  } = useDateRange();

  useEffect(() => {
    setBreadcrumbs([{ label: "Costs" }]);
  }, [setBreadcrumbs]);

  const [today, setToday] = useState(() => new Date().toDateString());
  const todayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const schedule = () => {
      const now = new Date();
      const ms = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
      todayTimerRef.current = setTimeout(() => {
        setToday(new Date().toDateString());
        schedule();
      }, ms);
    };
    schedule();
    return () => {
      if (todayTimerRef.current != null) clearTimeout(todayTimerRef.current);
    };
  }, []);

  const weekRange = useMemo(() => currentWeekRange(), [today]);
  const companyId = selectedCompanyId ?? NO_COMPANY;
  const {
    budgetData, budgetLoading, budgetError, policyMutation, incidentMutation,
    spendData, spendLoading, spendError, financeData, financeLoading, financeError,
    agentModelRows, providerData, billerData, providerOutcomeData, quotaLoading,
    byProvider, byBiller, providerRowsByBiller, weekSpendByProvider, weekSpendByBiller,
    windowSpendByProvider, quotaWindowsByProvider, quotaErrorsByProvider, quotaSourcesByProvider,
    deficitNotchByProvider, providers, billers,
    modelTotals, topAgent, topFinanceEvents, budgetPolicies, activeBudgetIncidents, budgetPoliciesByScope,
  } = useCostsData({ companyId, selectedCompanyId, customReady, from, to, weekRange, mainTab, preset });

  const [expandedAgents, setExpandedAgents] = useState<Set<string>>(new Set());
  useEffect(() => {
    setExpandedAgents(new Set());
  }, [companyId, from, to]);

  function toggleAgent(agentId: string) {
    setExpandedAgents((prev) => {
      const next = new Set(prev);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }

  const effectiveProvider =
    activeProvider === "all" || providers.includes(activeProvider) ? activeProvider : "all";
  useEffect(() => {
    if (effectiveProvider !== activeProvider) setActiveProvider("all");
  }, [effectiveProvider, activeProvider]);

  const effectiveBiller =
    activeBiller === "all" || billers.includes(activeBiller) ? activeBiller : "all";
  useEffect(() => {
    if (effectiveBiller !== activeBiller) setActiveBiller("all");
  }, [effectiveBiller, activeBiller]);

  const providerTabItems = useMemo(() => buildUsageTabItems("All providers", byProvider), [byProvider]);
  const billerTabItems = useMemo(() => buildUsageTabItems("All billers", byBiller), [byBiller]);

  const inferenceTokenTotal =
    (spendData?.byAgent ?? []).reduce(
      (sum, row) => sum + row.inputTokens + row.cachedInputTokens + row.outputTokens,
      0,
    );

  const spendCents = spendData?.summary.spendCents ?? 0;
  const budgetCents = spendData?.summary.budgetCents ?? 0;
  const utilization = spendData?.summary.utilizationPercent ?? 0;

  const rangeDays = useMemo(() => {
    if (!from) return null;
    const start = new Date(from).getTime();
    const end = Math.min(to ? new Date(to).getTime() : Date.now(), Date.now());
    return Math.max(1, Math.ceil((end - start) / 86_400_000));
  }, [from, to]);
  const dailyCents = rangeDays ? spendCents / rangeDays : 0;
  const daysInMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();
  const projectedMonthCents = dailyCents * daysInMonth;

  const activeCsvExport = useMemo(
    () =>
      buildActiveCsvExport({
        mainTab,
        spendData,
        budgetPolicies,
        providerData,
        effectiveProvider,
        billerData,
        effectiveBiller,
        financeEvents: topFinanceEvents,
      }),
    [mainTab, spendData, budgetPolicies, providerData, effectiveProvider, billerData, effectiveBiller, topFinanceEvents],
  );

  const handleExportCsv = useCallback(() => {
    if (activeCsvExport.rows.length === 0) return;
    const rangeTag = preset === "custom" && customFrom && customTo ? `${customFrom}_to_${customTo}` : preset;
    downloadCsv(`costs-${mainTab}-${rangeTag}.csv`, activeCsvExport.headers, activeCsvExport.rows);
  }, [activeCsvExport, mainTab, preset, customFrom, customTo]);

  if (!selectedCompanyId) {
    return <EmptyState icon={DollarSign} message="Select a company to view costs." />;
  }

  const showCustomPrompt = preset === "custom" && !customReady;
  const showOverviewLoading = (spendLoading || financeLoading) && customReady;
  const overviewError = spendError ?? financeError;

  const renderProviderQuotaCard = (provider: string) => (
    <ProviderQuotaCard
      key={provider}
      provider={provider}
      rows={byProvider.get(provider) ?? []}
      budgetMonthlyCents={spendData?.summary.budgetCents ?? 0}
      totalCompanySpendCents={spendData?.summary.spendCents ?? 0}
      weekSpendCents={weekSpendByProvider.get(provider) ?? 0}
      windowRows={windowSpendByProvider.get(provider) ?? []}
      showDeficitNotch={deficitNotchByProvider.get(provider) ?? false}
      quotaWindows={quotaWindowsByProvider.get(provider) ?? []}
      quotaError={quotaErrorsByProvider.get(provider) ?? null}
      quotaSource={quotaSourcesByProvider.get(provider) ?? null}
      quotaLoading={quotaLoading}
    />
  );

  const renderBillerSpendCard = (biller: string) => {
    const row = (byBiller.get(biller) ?? [])[0];
    if (!row) return null;
    return (
      <BillerSpendCard
        key={biller}
        row={row}
        weekSpendCents={weekSpendByBiller.get(biller) ?? 0}
        budgetMonthlyCents={spendData?.summary.budgetCents ?? 0}
        totalCompanySpendCents={spendData?.summary.spendCents ?? 0}
        providerRows={providerRowsByBiller.get(biller) ?? []}
      />
    );
  };

  const renderIncidentCard = (incident: (typeof activeBudgetIncidents)[number]) => (
    <div
      key={incident.id}
      className={!canAdmin ? "[&_input]:pointer-events-none [&_input]:opacity-60" : undefined}
      title={!canAdmin ? "Admin or owner role required to resolve budget incidents" : undefined}
    >
      <BudgetIncidentCard
        incident={incident}
        isMutating={!canAdmin || incidentMutation.isPending}
        onKeepPaused={() => canAdmin && incidentMutation.mutate({ incidentId: incident.id, action: "keep_paused" })}
        onRaiseAndResume={(amount) =>
          canAdmin && incidentMutation.mutate({ incidentId: incident.id, action: "raise_budget_and_resume", amount })
        }
      />
    </div>
  );

  return (
    <div className="space-y-3 tabular-nums">
      <div className="space-y-2">
        <div className="cockpit-toolbar tactile-card min-h-10 h-auto py-1 sm:h-10 sm:py-0 flex-wrap sm:flex-nowrap w-full rounded-xl pl-2 pr-1.5">
          <div className="flex min-w-16 flex-1 items-baseline gap-2 overflow-hidden sm:min-w-0">
            <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">Costs</h1>
            <p className="hidden truncate text-xs text-muted-foreground sm:block">
              Inference spend, platform fees, credits, and live quota windows.
            </p>
          </div>
          <div role="group" aria-label="Cost date range presets" className="ml-auto flex w-full max-w-full overflow-x-auto items-center gap-0.5 rounded-md border border-border bg-muted/70 p-0.5 sm:w-auto">
            {PRESET_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={preset === key}
                className={cn(
                  "h-6 cursor-pointer whitespace-nowrap rounded-md px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  preset === key
                    ? "bg-card font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setPreset(key)}
              >
                {PRESET_LABELS[key]}
              </button>
            ))}
          </div>
        </div>

        {preset === "custom" ? (
          <div className="tactile-card flex min-h-10 flex-wrap items-center gap-2 rounded-xl px-2 py-1">
            <span className="text-[10.5px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">Custom range</span>
            <input
              type="date"
              aria-label="Custom start date"
              value={customFrom}
              onChange={(event) => setCustomFrom(event.target.value)}
              className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <span className="text-xs text-muted-foreground">to</span>
            <input
              type="date"
              aria-label="Custom end date"
              value={customTo}
              onChange={(event) => setCustomTo(event.target.value)}
              className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        ) : null}

        <section
          aria-label="Cost telemetry"
          className={cn(TACTILE_CARD_CLASS, "grid grid-cols-2 divide-x divide-border overflow-hidden lg:grid-cols-4")}
        >
          <TelemetryCell
            label={preset === "mtd" ? "MTD spend" : `${PRESET_LABELS[preset]} spend`}
            value={formatCents(spendCents)}
            sub={`${formatTokens(inferenceTokenTotal)} tokens · ${rangeDays ? `${rangeDays}d elapsed` : "all time"}`}
            dot="bg-primary"
          />
          <TelemetryCell
            label="Budget utilization"
            value={budgetCents > 0 ? `${utilization}%` : "Open"}
            sub={activeBudgetIncidents.length > 0
              ? `${activeBudgetIncidents.length} budget incident${activeBudgetIncidents.length === 1 ? "" : "s"} · ${budgetData?.pausedAgentCount ?? 0} agents paused`
              : budgetCents > 0 ? `${formatCents(spendCents)} of ${formatCents(budgetCents)} monthly cap` : "No monthly cap configured"}
            dot={
              activeBudgetIncidents.length > 0
                ? "bg-destructive animate-pulse"
                : budgetCents <= 0
                  ? "bg-muted-foreground/50"
                  : utilization > 90
                    ? "bg-destructive"
                    : utilization > 70
                      ? "bg-[var(--pw-amber)]"
                      : "bg-[var(--pw-emerald)]"
            }
            visual={
              budgetCents > 0 ? (
                <MiniBar
                  percent={utilization}
                  tone={
                    utilization > 90
                      ? "bg-destructive"
                      : utilization > 70
                        ? "bg-[var(--pw-amber)]"
                        : "bg-[var(--pw-emerald)]"
                  }
                />
              ) : undefined
            }
          />
          <TelemetryCell
            label="Active spend rate"
            value={rangeDays ? `${formatCents(dailyCents)} / day` : "—"}
            sub={budgetCents > 0 && preset === "mtd" ? `~${formatCents(projectedMonthCents)} by month end` : `${formatCents(spendCents)} over ${rangeDays ? `${rangeDays}d` : "all time"}`}
            dot="bg-[var(--pw-amber)]"
            visual={
              budgetCents > 0 ? (
                <MiniBar
                  percent={(projectedMonthCents / budgetCents) * 100}
                  tone={
                    projectedMonthCents > budgetCents
                      ? "bg-destructive"
                      : projectedMonthCents > budgetCents * 0.8
                        ? "bg-[var(--pw-amber)]"
                        : "bg-[var(--pw-emerald)]"
                  }
                />
              ) : undefined
            }
          />
          <TelemetryCell
            label="Top cost driver"
            value={topAgent ? topAgent.agentName ?? topAgent.agentId : "—"}
            sub={topAgent ? `${formatCents(topAgent.costCents)} · ${spendCents > 0 ? Math.round((topAgent.costCents / spendCents) * 100) : 0}% of spend` : "No cost events yet"}
            dot="bg-primary"
            visual={topAgent ? <MiniBar percent={spendCents > 0 ? (topAgent.costCents / spendCents) * 100 : 0} tone="bg-primary" /> : undefined}
          />
        </section>

        <BudgetAlertBar
          spendCents={spendCents}
          budgetCents={budgetCents}
          utilizationPercent={utilization}
          projectedMonthCents={preset === "mtd" && rangeDays ? projectedMonthCents : undefined}
          activeIncidentCount={activeBudgetIncidents.length}
          pausedAgentCount={budgetData?.pausedAgentCount ?? 0}
          onOpenBudgets={() => handleMainTabChange("budgets")}
        />
      </div>

      <Tabs value={mainTab} onValueChange={(value) => handleMainTabChange(value as CostsMainTab)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList variant="line" className="justify-start">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="budgets">Budgets</TabsTrigger>
            <TabsTrigger value="providers">Providers</TabsTrigger>
            <TabsTrigger value="billers">Billers</TabsTrigger>
            <TabsTrigger value="finance">Finance</TabsTrigger>
          </TabsList>
          <button
            type="button"
            disabled={activeCsvExport.rows.length === 0}
            onClick={handleExportCsv}
            aria-label={`Export ${mainTab} CSV`}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Download className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>Export CSV</span>
          </button>
        </div>

        <TabsContent value="overview" className="mt-4 space-y-4">
          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : showOverviewLoading ? (
            <PageSkeleton variant="costs" />
          ) : overviewError ? (
            <p role="alert" className="text-sm text-destructive">{(overviewError as Error).message}</p>
          ) : (
            <>
              {activeBudgetIncidents.length > 0 ? (
                <div className="grid gap-4 xl:grid-cols-2">
                  {activeBudgetIncidents.slice(0, 2).map(renderIncidentCard)}
                </div>
              ) : null}

              <div className="grid gap-3.5 xl:grid-cols-2">
                <CockpitCard
                  title="Spend by agent"
                  description="What each agent consumed in the selected period."
                  action={<span className="font-mono text-[11px] tabular-nums text-muted-foreground">{spendData?.byAgent.length ?? 0} agents</span>}
                >
                  {(spendData?.byAgent.length ?? 0) === 0 ? (
                    <p className="px-4 py-3 text-sm text-muted-foreground">No cost events yet.</p>
                  ) : (
                    spendData?.byAgent.map((row) => {
                      const modelRows = agentModelRows.get(row.agentId) ?? [];
                      const isExpanded = expandedAgents.has(row.agentId);
                      const hasBreakdown = modelRows.length > 0;
                      const sharePct = spendCents > 0 ? Math.round((row.costCents / spendCents) * 100) : 0;
                      return (
                        <div key={row.agentId}>
                          <button
                            type="button"
                            disabled={!hasBreakdown}
                            aria-expanded={hasBreakdown ? isExpanded : undefined}
                            onClick={() => hasBreakdown && toggleAgent(row.agentId)}
                            className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_max-content] items-center gap-x-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              {hasBreakdown ? (
                                isExpanded
                                  ? <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                                  : <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                              ) : (
                                <span className="size-3 shrink-0" />
                              )}
                              <Identity name={row.agentName ?? row.agentId} size="sm" />
                              {row.agentStatus === "terminated" ? <StatusBadge status="terminated" /> : null}
                            </div>
                            <div className="text-right text-xs tabular-nums">
                              <div className="text-sm font-semibold text-foreground">
                                {formatCents(row.costCents)}
                                <span className="ml-1 font-mono text-xs font-normal text-muted-foreground">{sharePct}%</span>
                              </div>
                              <div className="text-muted-foreground">
                                in {formatTokens(row.inputTokens + row.cachedInputTokens)} · out {formatTokens(row.outputTokens)}
                                {(row.apiRunCount > 0 || row.subscriptionRunCount > 0)
                                  ? ` · ${row.apiRunCount} api · ${row.subscriptionRunCount} sub`
                                  : ""}
                              </div>
                            </div>
                          </button>
                          <div className="h-0.5 bg-muted">
                            <div className="h-full bg-primary" style={{ width: `${sharePct}%` }} />
                          </div>

                          {isExpanded && modelRows.length > 0 ? (
                            <div className="space-y-1.5 border-t border-border bg-muted/50 px-4 py-2.5">
                              {modelRows.map((modelRow) => {
                                const modelSharePct = row.costCents > 0 ? Math.round((modelRow.costCents / row.costCents) * 100) : 0;
                                return (
                                  <div
                                    key={`${modelRow.provider}:${modelRow.model}:${modelRow.billingType}`}
                                    className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-x-3 text-xs"
                                  >
                                    <div className="min-w-0">
                                      <div className="truncate font-medium text-foreground">
                                        {providerDisplayName(modelRow.provider)}
                                        <span className="mx-1 text-muted-foreground">/</span>
                                        <span className="font-mono">{modelRow.model}</span>
                                      </div>
                                      <div className="truncate text-muted-foreground">
                                        {providerDisplayName(modelRow.biller)} · {billingTypeDisplayName(modelRow.billingType)}
                                      </div>
                                    </div>
                                    <div className="text-right tabular-nums">
                                      <div className="font-medium text-foreground">
                                        {formatCents(modelRow.costCents)}
                                        <span className="ml-1 font-mono font-normal text-muted-foreground">({modelSharePct}%)</span>
                                      </div>
                                      <div className="text-muted-foreground">
                                        {formatTokens(modelRow.inputTokens + modelRow.cachedInputTokens + modelRow.outputTokens)} tok
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </CockpitCard>

                <CockpitCard
                  title="Spend by model"
                  description="Provider / model totals across all agents in the selected period."
                  action={<span className="font-mono text-[11px] tabular-nums text-muted-foreground">{modelTotals.length} models</span>}
                >
                  {modelTotals.length === 0 ? (
                    <p className="px-4 py-3 text-sm text-muted-foreground">No cost events yet.</p>
                  ) : (
                    modelTotals.map((row) => {
                      const sharePct = spendCents > 0 ? Math.round((row.costCents / spendCents) * 100) : 0;
                      return (
                        <div
                          key={`${row.provider}:${row.model}`}
                          className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-x-3 px-4 py-2.5 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium text-foreground">
                              {providerDisplayName(row.provider)}
                              <span className="mx-1 text-muted-foreground">/</span>
                              <span className="font-mono">{row.model}</span>
                            </div>
                            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full border border-border bg-muted">
                              <div className="h-full rounded-full bg-primary" style={{ width: `${sharePct}%` }} />
                            </div>
                          </div>
                          <div className="text-right tabular-nums">
                            <div className="font-semibold text-foreground">
                              {formatCents(row.costCents)}
                              <span className="ml-1 font-mono font-normal text-muted-foreground">{sharePct}%</span>
                            </div>
                            <div className="text-muted-foreground">{formatTokens(row.tokens)} tok</div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </CockpitCard>
              </div>

              <div className="grid gap-3.5 xl:grid-cols-2">
                <div className="space-y-3.5">
                  <CockpitCard
                    title="By work context"
                    description="Run costs attributed through work-context-linked items."
                    action={<span className="font-mono text-[11px] tabular-nums text-muted-foreground">{spendData?.byProject.length ?? 0} contexts</span>}
                  >
                    {(spendData?.byProject.length ?? 0) === 0 ? (
                      <p className="px-4 py-3 text-sm text-muted-foreground">No work-context-attributed run costs yet.</p>
                    ) : (
                      spendData?.byProject.map((row, index) => (
                        <div
                          key={row.projectId ?? `unattributed-${index}`}
                          className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
                        >
                          <span className="truncate text-foreground">{row.projectName ?? row.projectId ?? "Unattributed"}</span>
                          <span className="font-mono font-semibold tabular-nums text-foreground">{formatCents(row.costCents)}</span>
                        </div>
                      ))
                    )}
                  </CockpitCard>

                  <FinanceTimelineCard rows={topFinanceEvents.slice(0, 6)} emptyMessage="No finance events yet. Add account-level charges once biller invoices or credits land." />
                </div>

                <FinanceSummaryCard
                  debitCents={financeData?.summary.debitCents ?? 0}
                  creditCents={financeData?.summary.creditCents ?? 0}
                  netCents={financeData?.summary.netCents ?? 0}
                  estimatedDebitCents={financeData?.summary.estimatedDebitCents ?? 0}
                  eventCount={financeData?.summary.eventCount ?? 0}
                />
              </div>
            </>
          )}
        </TabsContent>

        <TabsContent value="budgets" className="mt-4 space-y-4">
          {budgetLoading ? (
            <PageSkeleton variant="costs" />
          ) : budgetError ? (
            <p role="alert" className="text-sm text-destructive">{(budgetError as Error).message}</p>
          ) : (
            <>
              <Card className={TACTILE_CARD_CLASS}>
                <CardHeader className="px-5 pt-5 pb-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Budget control plane</CardTitle>
                    {!canAdmin && (
                      <span
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--pw-amber)]/35 bg-[var(--pw-amber-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pw-amber)]"
                        title="Admin or owner role required to edit budget policies or resolve incidents"
                      >
                        <Lock className="size-3 shrink-0" aria-hidden="true" />
                        Read-only{currentRole ? ` (${currentRole})` : ""} · Admin or owner role required
                      </span>
                    )}
                  </div>
                  <CardDescription>
                    Hard-stop spend limits for agents and work contexts. Provider subscription quota stays separate and appears under Providers.
                  </CardDescription>
                </CardHeader>
                <CardContent className="grid gap-3 px-5 pb-5 pt-0 md:grid-cols-4">
                  <MetricTile label="Active incidents" value={String(activeBudgetIncidents.length)} subtitle="Open soft or hard threshold crossings" icon={ReceiptText} />
                  <MetricTile label="Pending approvals" value={String(budgetData?.pendingApprovalCount ?? 0)} subtitle="Budget override approvals awaiting board action" icon={ArrowUpRight} />
                  <MetricTile label="Paused agents" value={String(budgetData?.pausedAgentCount ?? 0)} subtitle="Agent heartbeats blocked by budget" icon={Coins} />
                  <MetricTile label="Paused work contexts" value={String(budgetData?.pausedProjectCount ?? 0)} subtitle="Work-context execution blocked by budget" icon={DollarSign} />
                </CardContent>
              </Card>

              {activeBudgetIncidents.length > 0 ? (
                <div className="space-y-3">
                  <div>
                    <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Active incidents</h2>
                    <p className="text-sm text-muted-foreground">
                      Resolve hard stops here by raising the budget or explicitly keeping the scope paused.
                    </p>
                  </div>
                  <div className="grid gap-4 xl:grid-cols-2">
                    {activeBudgetIncidents.map(renderIncidentCard)}
                  </div>
                </div>
              ) : null}

              <div className="space-y-5">
                {(["company", "agent", "project"] as const).map((scopeType) => {
                  const rows = budgetPoliciesByScope[scopeType];
                  if (rows.length === 0) return null;
                  return (
                    <section key={scopeType} className="space-y-3">
                      <div>
                        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{scopeType === "project" ? "Work context budgets" : `${scopeType} budgets`}</h2>
                        <p className="text-sm text-muted-foreground">
                          {scopeType === "company"
                            ? "Company-wide monthly policy."
                            : scopeType === "agent"
                              ? "Recurring monthly spend policies for individual agents."
                              : "Lifetime spend policies for execution-bound work contexts."}
                        </p>
                      </div>
                      <div className="grid gap-4 xl:grid-cols-2">
                        {rows.map((summary) => (
                          <BudgetPolicyCard
                            key={summary.policyId}
                            summary={summary}
                            isSaving={policyMutation.isPending}
                            onSave={
                              canAdmin
                                ? (amount) =>
                                    policyMutation.mutate({
                                      scopeType: summary.scopeType,
                                      scopeId: summary.scopeId,
                                      amount,
                                      windowKind: summary.windowKind,
                                    })
                                : undefined
                            }
                          />
                        ))}
                      </div>
                    </section>
                  );
                })}

                {budgetPolicies.length === 0 ? (
                  <Card className={TACTILE_CARD_CLASS}>
                    <CardContent className="px-5 py-8 text-sm text-muted-foreground">
                      No budget policies yet. Set agent and work-context budgets from their detail pages, or use the existing company monthly budget control.
                    </CardContent>
                  </Card>
                ) : null}
              </div>
            </>
          )}
        </TabsContent>

        <TabsContent value="providers" className="mt-4 space-y-4">
          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : (
            <>
              <ProviderOutcomesCard rows={providerOutcomeData ?? []} />
              <Tabs value={effectiveProvider} onValueChange={setActiveProvider}>
                <PageTabBar items={providerTabItems} value={effectiveProvider} />

                <TabsContent value="all" className="mt-4">
                  {providers.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No cost events in this period.</p>
                  ) : (
                    <div className="grid gap-4 md:grid-cols-2">{providers.map(renderProviderQuotaCard)}</div>
                  )}
                </TabsContent>

                {providers.map((provider) => (
                  <TabsContent key={provider} value={provider} className="mt-4">
                    {renderProviderQuotaCard(provider)}
                  </TabsContent>
                ))}
              </Tabs>
            </>
          )}
        </TabsContent>

        <TabsContent value="billers" className="mt-4 space-y-4">
          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : (
            <Tabs value={effectiveBiller} onValueChange={setActiveBiller}>
              <PageTabBar items={billerTabItems} value={effectiveBiller} />

              <TabsContent value="all" className="mt-4">
                {billers.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No billable events in this period.</p>
                ) : (
                  <div className="grid gap-4 md:grid-cols-2">{billers.map(renderBillerSpendCard)}</div>
                )}
              </TabsContent>

              {billers.map((biller) => (
                <TabsContent key={biller} value={biller} className="mt-4">
                  {renderBillerSpendCard(biller)}
                </TabsContent>
              ))}
            </Tabs>
          )}
        </TabsContent>

        <TabsContent value="finance" className="mt-4 space-y-4">
          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : financeLoading ? (
            <PageSkeleton variant="costs" />
          ) : financeError ? (
            <p role="alert" className="text-sm text-destructive">{(financeError as Error).message}</p>
          ) : (
            <>
              <FinanceSummaryCard
                debitCents={financeData?.summary.debitCents ?? 0}
                creditCents={financeData?.summary.creditCents ?? 0}
                netCents={financeData?.summary.netCents ?? 0}
                estimatedDebitCents={financeData?.summary.estimatedDebitCents ?? 0}
                eventCount={financeData?.summary.eventCount ?? 0}
              />

              <div className="grid gap-4 xl:grid-cols-[minmax(0,55%)_minmax(0,45%)]">
                <div className="space-y-4">
                  <Card className={TACTILE_CARD_CLASS}>
                    <CardHeader className="px-5 pt-5 pb-2">
                      <CardTitle className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">By biller</CardTitle>
                      <CardDescription>Account-level financial events grouped by who charged or credited them.</CardDescription>
                    </CardHeader>
                    <CardContent className="grid gap-4 px-5 pb-5 pt-2 md:grid-cols-2">
                      {(financeData?.byBiller.length ?? 0) === 0 ? (
                        <p className="text-sm text-muted-foreground">No finance events yet.</p>
                      ) : (
                        financeData?.byBiller.map((row) => <FinanceBillerCard key={row.biller} row={row} />)
                      )}
                    </CardContent>
                  </Card>
                  <FinanceTimelineCard rows={topFinanceEvents} />
                </div>

                <FinanceKindCard rows={financeData?.byKind ?? []} />
              </div>
            </>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
