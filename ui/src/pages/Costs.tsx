import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  BudgetPolicySummary,
  CostByAgent,
  CostByAgentModel,
  CostWindowSpendRow,
  FinanceEvent,
  QuotaWindow,
} from "@paperwork/shared";
import { ArrowDownLeft, ArrowUpRight, ChevronDown, ChevronRight, Coins, DollarSign, Download, Lock, ReceiptText } from "lucide-react";
import { budgetsApi } from "../api/budgets";
import { costsApi } from "../api/costs";
import { BillerSpendCard } from "../components/BillerSpendCard";
import { BudgetIncidentCard } from "../components/BudgetIncidentCard";
import { BudgetPolicyCard } from "../components/BudgetPolicyCard";
import { BudgetAlertBar } from "../components/costs/BudgetAlertBar";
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
import { downloadCsv, type CsvCellValue } from "../lib/csvExport";
import { queryKeys } from "../lib/queryKeys";
import { billingTypeDisplayName, cn, formatCents, formatTokens, providerDisplayName } from "../lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const NO_COMPANY = "__none__";
const COST_TABS = ["overview", "budgets", "providers", "billers", "finance"] as const;
type CostsMainTab = (typeof COST_TABS)[number];
const VALID_COST_TABS = new Set<string>(COST_TABS);

function parseCostsTab(search: string): CostsMainTab {
  const raw = new URLSearchParams(search).get("tab")?.trim() ?? "";
  return VALID_COST_TABS.has(raw) ? (raw as CostsMainTab) : "overview";
}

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

function centsToUsdString(cents: number): string {
  return (cents / 100).toFixed(2);
}

function currentWeekRange(): { from: string; to: string } {
  const now = new Date();
  const day = now.getDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon, 0, 0, 0, 0);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6, 23, 59, 59, 999);
  return { from: mon.toISOString(), to: sun.toISOString() };
}

function sumCentsBy<T extends { costCents: number }>(rows: readonly T[] | undefined, keyOf: (row: T) => string): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows ?? []) {
    const key = keyOf(row);
    map.set(key, (map.get(key) ?? 0) + row.costCents);
  }
  return map;
}

function groupRowsBy<T>(rows: readonly T[] | undefined, keyOf: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows ?? []) {
    const key = keyOf(row);
    const group = map.get(key);
    if (group) group.push(row);
    else map.set(key, [row]);
  }
  return map;
}

type TokenCostRow = { inputTokens: number; cachedInputTokens: number; outputTokens: number; costCents: number };

function UsageTabLabel({ name, rows }: { name: string; rows: readonly TokenCostRow[] }) {
  const totalTokens = rows.reduce((sum, row) => sum + row.inputTokens + row.cachedInputTokens + row.outputTokens, 0);
  const totalCost = rows.reduce((sum, row) => sum + row.costCents, 0);
  return (
    <span className="flex items-center gap-1.5">
      <span>{providerDisplayName(name)}</span>
      <span className="font-mono text-xs text-muted-foreground">{formatTokens(totalTokens)}</span>
      <span className="text-xs text-muted-foreground">{formatCents(totalCost)}</span>
    </span>
  );
}

function buildUsageTabItems<T extends TokenCostRow>(allLabel: string, grouped: Map<string, T[]>) {
  const keys = Array.from(grouped.keys());
  const allTokens = keys.reduce(
    (sum, k) => sum + (grouped.get(k)?.reduce((acc, r) => acc + r.inputTokens + r.cachedInputTokens + r.outputTokens, 0) ?? 0),
    0,
  );
  const allCents = keys.reduce(
    (sum, k) => sum + (grouped.get(k)?.reduce((acc, r) => acc + r.costCents, 0) ?? 0),
    0,
  );
  return [
    {
      value: "all",
      label: (
        <span className="flex items-center gap-1.5">
          <span>{allLabel}</span>
          {keys.length > 0 ? (
            <>
              <span className="font-mono text-xs text-muted-foreground">{formatTokens(allTokens)}</span>
              <span className="text-xs text-muted-foreground">{formatCents(allCents)}</span>
            </>
          ) : null}
        </span>
      ),
    },
    ...keys.map((key) => ({ value: key, label: <UsageTabLabel name={key} rows={grouped.get(key) ?? []} /> })),
  ];
}

const TACTILE_CARD_CLASS = "tactile-card rounded-xl";

function MetricTile({
  label,
  value,
  subtitle,
  icon: Icon,
}: {
  label: string;
  value: string;
  subtitle: string;
  icon: ComponentType<{ className?: string }>;
}) {
  return (
    <div className="rounded-xl border border-border bg-muted/50 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">{label}</div>
          <div className="mt-2 text-2xl font-semibold tabular-nums text-foreground">{value}</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">{subtitle}</div>
        </div>
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card">
          <Icon className="size-4 text-muted-foreground" />
        </div>
      </div>
    </div>
  );
}

/** One cell of the 1-row cost telemetry strip. Any mini bar/sparkline sits in the header row (shrink-0, right) so it never overlaps value/subtext. */
function TelemetryCell({ label, value, sub, dot, visual }: { label: string; value: string; sub: string; dot: string; visual?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          <span aria-hidden className={`size-2 shrink-0 rounded-full ${dot}`} />
          <span className="truncate">{label}</span>
        </span>
        {visual && <span className="shrink-0">{visual}</span>}
      </div>
      <span className="truncate text-xl font-bold leading-tight tabular-nums text-foreground">{value}</span>
      <span className="truncate text-[11px] tabular-nums text-muted-foreground">{sub}</span>
    </div>
  );
}

function MiniBar({ percent, tone = "bg-primary" }: { percent: number; tone?: string }) {
  return (
    <span className="block h-1.5 w-16 overflow-hidden rounded-full border border-border bg-muted">
      <span className={cn("block h-full rounded-full transition-[width] duration-150", tone)} style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
    </span>
  );
}

/** Combo 1 tactile cockpit breakdown card using warm-paper semantic tokens. */
function CockpitCard({ title, description, action, children }: { title: string; description: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className={cn(TACTILE_CARD_CLASS, "flex min-w-0 flex-col overflow-hidden")}>
      <header className="flex items-center justify-between gap-3 border-b border-border bg-muted/50 px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">{title}</h2>
          <p className="truncate text-[11px] text-muted-foreground">{description}</p>
        </div>
        {action}
      </header>
      <div className="divide-y divide-border">{children}</div>
    </section>
  );
}

function FinanceSummaryCard({
  debitCents,
  creditCents,
  netCents,
  estimatedDebitCents,
  eventCount,
}: {
  debitCents: number;
  creditCents: number;
  netCents: number;
  estimatedDebitCents: number;
  eventCount: number;
}) {
  return (
    <Card className={TACTILE_CARD_CLASS}>
      <CardHeader className="px-5 pt-5 pb-2">
        <CardTitle className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Finance ledger</CardTitle>
        <CardDescription>
          Account-level charges that do not map to a single inference request.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 px-5 pb-5 pt-2 sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile label="Debits" value={formatCents(debitCents)} subtitle={`${eventCount} total event${eventCount === 1 ? "" : "s"} in range`} icon={ArrowUpRight} />
        <MetricTile label="Credits" value={formatCents(creditCents)} subtitle="Refunds, offsets, and credit returns" icon={ArrowDownLeft} />
        <MetricTile label="Net" value={formatCents(netCents)} subtitle="Debit minus credit for the selected period" icon={ReceiptText} />
        <MetricTile label="Estimated" value={formatCents(estimatedDebitCents)} subtitle="Estimated debits that are not yet invoice-authoritative" icon={Coins} />
      </CardContent>
    </Card>
  );
}

export function Costs() {
  const { selectedCompanyId, canAdmin = true, currentRole } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();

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

  const { data: budgetData, isLoading: budgetLoading, error: budgetError } = useQuery({
    queryKey: queryKeys.budgets.overview(companyId),
    queryFn: () => budgetsApi.overview(companyId),
    enabled: !!selectedCompanyId && customReady,
    refetchInterval: 30_000,
    staleTime: 5_000,
  });

  const invalidateBudgetViews = () => {
    if (!selectedCompanyId) return;
    queryClient.invalidateQueries({ queryKey: queryKeys.budgets.overview(selectedCompanyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(selectedCompanyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(selectedCompanyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.projects.list(selectedCompanyId) });
  };

  const policyMutation = useMutation({
    mutationFn: (input: {
      scopeType: BudgetPolicySummary["scopeType"];
      scopeId: string;
      amount: number;
      windowKind: BudgetPolicySummary["windowKind"];
    }) =>
      budgetsApi.upsertPolicy(companyId, {
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        amount: input.amount,
        windowKind: input.windowKind,
      }),
    onSuccess: invalidateBudgetViews,
  });

  const incidentMutation = useMutation({
    mutationFn: (input: { incidentId: string; action: "keep_paused" | "raise_budget_and_resume"; amount?: number }) =>
      budgetsApi.resolveIncident(companyId, input.incidentId, input),
    onSuccess: invalidateBudgetViews,
  });

  const { data: spendData, isLoading: spendLoading, error: spendError } = useQuery({
    queryKey: queryKeys.costs(companyId, from || undefined, to || undefined),
    queryFn: async () => {
      const [summary, byAgent, byProject, byAgentModel] = await Promise.all([
        costsApi.summary(companyId, from || undefined, to || undefined),
        costsApi.byAgent(companyId, from || undefined, to || undefined),
        costsApi.byProject(companyId, from || undefined, to || undefined),
        costsApi.byAgentModel(companyId, from || undefined, to || undefined),
      ]);
      return { summary, byAgent, byProject, byAgentModel };
    },
    enabled: !!selectedCompanyId && customReady,
  });

  const { data: financeData, isLoading: financeLoading, error: financeError } = useQuery({
    queryKey: [
      queryKeys.financeSummary(companyId, from || undefined, to || undefined),
      queryKeys.financeByBiller(companyId, from || undefined, to || undefined),
      queryKeys.financeByKind(companyId, from || undefined, to || undefined),
      queryKeys.financeEvents(companyId, from || undefined, to || undefined, 18),
    ],
    queryFn: async () => {
      const [summary, byBiller, byKind, events] = await Promise.all([
        costsApi.financeSummary(companyId, from || undefined, to || undefined),
        costsApi.financeByBiller(companyId, from || undefined, to || undefined),
        costsApi.financeByKind(companyId, from || undefined, to || undefined),
        costsApi.financeEvents(companyId, from || undefined, to || undefined, 18),
      ]);
      return { summary, byBiller, byKind, events };
    },
    enabled: !!selectedCompanyId && customReady,
  });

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

  const agentModelRows = useMemo(() => {
    const map = new Map<string, CostByAgentModel[]>();
    for (const row of spendData?.byAgentModel ?? []) {
      const rows = map.get(row.agentId) ?? [];
      rows.push(row);
      map.set(row.agentId, rows);
    }
    for (const [agentId, rows] of map) {
      map.set(agentId, rows.slice().sort((a, b) => b.costCents - a.costCents));
    }
    return map;
  }, [spendData?.byAgentModel]);

  const { data: providerData } = useQuery({
    queryKey: queryKeys.usageByProvider(companyId, from || undefined, to || undefined),
    queryFn: () => costsApi.byProvider(companyId, from || undefined, to || undefined),
    enabled: !!selectedCompanyId && customReady && (mainTab === "providers" || mainTab === "billers"),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: billerData } = useQuery({
    queryKey: queryKeys.usageByBiller(companyId, from || undefined, to || undefined),
    queryFn: () => costsApi.byBiller(companyId, from || undefined, to || undefined),
    enabled: !!selectedCompanyId && customReady && mainTab === "billers",
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: weekData } = useQuery({
    queryKey: queryKeys.usageByProvider(companyId, weekRange.from, weekRange.to),
    queryFn: () => costsApi.byProvider(companyId, weekRange.from, weekRange.to),
    enabled: !!selectedCompanyId && (mainTab === "providers" || mainTab === "billers"),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: weekBillerData } = useQuery({
    queryKey: queryKeys.usageByBiller(companyId, weekRange.from, weekRange.to),
    queryFn: () => costsApi.byBiller(companyId, weekRange.from, weekRange.to),
    enabled: !!selectedCompanyId && mainTab === "billers",
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: providerOutcomeData } = useQuery({
    queryKey: queryKeys.providerModelOutcomes(companyId, from || undefined, to || undefined),
    queryFn: () => costsApi.providerModelOutcomes(companyId, from || undefined, to || undefined),
    enabled: !!selectedCompanyId && customReady && mainTab === "providers",
    refetchInterval: 60_000,
    staleTime: 30_000,
  });

  const { data: windowData } = useQuery({
    queryKey: queryKeys.usageWindowSpend(companyId),
    queryFn: () => costsApi.windowSpend(companyId),
    enabled: !!selectedCompanyId && mainTab === "providers",
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: quotaData, isLoading: quotaLoading } = useQuery({
    queryKey: queryKeys.usageQuotaWindows(companyId),
    queryFn: () => costsApi.quotaWindows(companyId),
    enabled: !!selectedCompanyId && mainTab === "providers",
    refetchInterval: 300_000,
    staleTime: 60_000,
  });

  const byProvider = useMemo(() => groupRowsBy(providerData, (row) => row.provider), [providerData]);
  const byBiller = useMemo(() => groupRowsBy(billerData, (row) => row.biller), [billerData]);
  const providerRowsByBiller = useMemo(() => groupRowsBy(providerData, (row) => row.biller), [providerData]);

  const weekSpendByProvider = useMemo(() => sumCentsBy(weekData, (row) => row.provider), [weekData]);
  const weekSpendByBiller = useMemo(() => sumCentsBy(weekBillerData, (row) => row.biller), [weekBillerData]);

  const windowSpendByProvider = useMemo(() => {
    const map = new Map<string, CostWindowSpendRow[]>();
    for (const row of windowData ?? []) {
      const rows = map.get(row.provider) ?? [];
      rows.push(row);
      map.set(row.provider, rows);
    }
    return map;
  }, [windowData]);

  const quotaWindowsByProvider = useMemo(() => {
    const map = new Map<string, QuotaWindow[]>();
    for (const result of quotaData ?? []) {
      if (result.ok && result.windows.length > 0) map.set(result.provider, result.windows);
    }
    return map;
  }, [quotaData]);

  const quotaErrorsByProvider = useMemo(() => {
    const map = new Map<string, string>();
    for (const result of quotaData ?? []) {
      if (!result.ok && result.error) map.set(result.provider, result.error);
    }
    return map;
  }, [quotaData]);

  const quotaSourcesByProvider = useMemo(() => {
    const map = new Map<string, string>();
    for (const result of quotaData ?? []) {
      if (typeof result.source === "string" && result.source.length > 0) map.set(result.provider, result.source);
    }
    return map;
  }, [quotaData]);

  const deficitNotchByProvider = useMemo(() => {
    const map = new Map<string, boolean>();
    if (preset !== "mtd") return map;
    const budget = spendData?.summary.budgetCents ?? 0;
    if (budget <= 0) return map;
    const totalSpend = spendData?.summary.spendCents ?? 0;
    const now = new Date();
    const daysElapsed = now.getDate();
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    for (const [providerKey, rows] of byProvider) {
      const providerCostCents = rows.reduce((sum, row) => sum + row.costCents, 0);
      const providerShare = totalSpend > 0 ? providerCostCents / totalSpend : 0;
      const providerBudget = budget * providerShare;
      if (providerBudget <= 0) {
        map.set(providerKey, false);
        continue;
      }
      const burnRate = providerCostCents / Math.max(daysElapsed, 1);
      map.set(providerKey, providerCostCents + burnRate * (daysInMonth - daysElapsed) > providerBudget);
    }
    return map;
  }, [preset, spendData, byProvider]);

  const providers = useMemo(() => Array.from(byProvider.keys()), [byProvider]);
  const billers = useMemo(() => Array.from(byBiller.keys()), [byBiller]);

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

  const modelTotals = useMemo(() => {
    const map = new Map<string, { provider: string; model: string; costCents: number; tokens: number }>();
    for (const row of spendData?.byAgentModel ?? []) {
      const key = `${row.provider}\u0000${row.model}`;
      const entry = map.get(key) ?? { provider: row.provider, model: row.model, costCents: 0, tokens: 0 };
      entry.costCents += row.costCents;
      entry.tokens += row.inputTokens + row.cachedInputTokens + row.outputTokens;
      map.set(key, entry);
    }
    return Array.from(map.values()).sort((a, b) => b.costCents - a.costCents);
  }, [spendData?.byAgentModel]);

  const topAgent = useMemo(
    () => (spendData?.byAgent ?? []).reduce<CostByAgent | null>((top, row) => (!top || row.costCents > top.costCents ? row : top), null),
    [spendData?.byAgent],
  );

  const topFinanceEvents = (financeData?.events ?? []) as FinanceEvent[];
  const budgetPolicies = budgetData?.policies ?? [];
  const activeBudgetIncidents = budgetData?.activeIncidents ?? [];
  const budgetPoliciesByScope = useMemo(() => ({
    company: budgetPolicies.filter((policy) => policy.scopeType === "company"),
    agent: budgetPolicies.filter((policy) => policy.scopeType === "agent"),
    project: budgetPolicies.filter((policy) => policy.scopeType === "project"),
  }), [budgetPolicies]);

  const activeCsvExport = useMemo((): { headers: string[]; rows: CsvCellValue[][] } => {
    if (mainTab === "overview") {
      const agents = spendData?.byAgent ?? [];
      if (agents.length > 0) {
        return {
          headers: ["Agent", "Agent ID", "Status", "Cost (USD)", "Input Tokens", "Cached Input Tokens", "Output Tokens", "API Runs", "Subscription Runs"],
          rows: agents.map((r) => [r.agentName ?? r.agentId, r.agentId, r.agentStatus ?? "", centsToUsdString(r.costCents), r.inputTokens, r.cachedInputTokens, r.outputTokens, r.apiRunCount, r.subscriptionRunCount]),
        };
      }
      return {
        headers: ["Work Context", "Cost (USD)", "Input Tokens", "Cached Input Tokens", "Output Tokens"],
        rows: (spendData?.byProject ?? []).map((r) => [r.projectName ?? r.projectId ?? "Unattributed", centsToUsdString(r.costCents), r.inputTokens, r.cachedInputTokens, r.outputTokens]),
      };
    }
    if (mainTab === "budgets") {
      return {
        headers: ["Scope Type", "Scope", "Window", "Limit (USD)", "Observed (USD)", "Utilization (%)", "Status"],
        rows: budgetPolicies.map((p) => [p.scopeType, p.scopeName, p.windowKind, centsToUsdString(p.amount), centsToUsdString(p.observedAmount), Math.round(p.utilizationPercent), p.status]),
      };
    }
    if (mainTab === "providers") {
      const rows = (providerData ?? []).filter((r) => effectiveProvider === "all" || r.provider === effectiveProvider);
      return {
        headers: ["Provider", "Biller", "Model", "Billing Type", "Cost (USD)", "Input Tokens", "Cached Input Tokens", "Output Tokens"],
        rows: rows.map((r) => [providerDisplayName(r.provider), providerDisplayName(r.biller), r.model, billingTypeDisplayName(r.billingType), centsToUsdString(r.costCents), r.inputTokens, r.cachedInputTokens, r.outputTokens]),
      };
    }
    if (mainTab === "billers") {
      const rows = (billerData ?? []).filter((r) => effectiveBiller === "all" || r.biller === effectiveBiller);
      return {
        headers: ["Biller", "Cost (USD)", "Input Tokens", "Cached Input Tokens", "Output Tokens", "API Runs", "Subscription Runs"],
        rows: rows.map((r) => [providerDisplayName(r.biller), centsToUsdString(r.costCents), r.inputTokens, r.cachedInputTokens, r.outputTokens, r.apiRunCount, r.subscriptionRunCount]),
      };
    }
    return {
      headers: ["Occurred At", "Biller", "Event Kind", "Direction", "Amount (USD)", "Currency", "Description"],
      rows: topFinanceEvents.map((e) => [e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt), providerDisplayName(e.biller), e.eventKind, e.direction, centsToUsdString(e.amountCents), e.currency, e.description ?? ""]),
    };
  }, [mainTab, spendData, budgetPolicies, providerData, effectiveProvider, billerData, effectiveBiller, topFinanceEvents]);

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
