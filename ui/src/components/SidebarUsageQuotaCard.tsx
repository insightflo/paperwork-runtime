import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@/lib/router";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { budgetsApi } from "../api/budgets";
import { costsApi } from "../api/costs";
import { dashboardApi } from "../api/dashboard";
import { queryKeys } from "../lib/queryKeys";
import { cn, providerDisplayName } from "../lib/utils";
import {
  getCurrentUtcMonthRange,
  normalizeBudgetAndUsage,
  normalizeSubscriptionQuotas,
  summarizeForSidebar,
  type SidebarUsageSummary,
  type UsageProbeIssue,
} from "../lib/usage-quota-model";
import { SidebarDualRingSvg, UsageSegmentedBarSvg, usageSeverityTextClass } from "./usage/UsageLimitSvgPrimitives";

const NONE_COMPANY_ID = "__none__";
const REFRESH_POLL_MS = 2_500;
const REFRESH_POLL_LIMIT = 3;
const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
interface SafeQueryResult<T> { data?: T; refetch?: () => unknown }
function safeQuery<T>(query: SafeQueryResult<T> | undefined): SafeQueryResult<T> { return query ?? {}; }
function rounded(value: number): number { return Math.round(Math.max(0, Math.min(100, value))); }
function usageCopy(label: string, usedPercent: number): string { const used = rounded(usedPercent); return `${label}: 사용 ${used}% · 남음 ${100 - used}%`; }
function severityCue(usedPercent: number): string { return usedPercent >= 90 ? "위험" : usedPercent >= 75 ? "주의" : "정상"; }

function RowLink({ to, label, onNavigate, children }: { to: string; label: string; onNavigate?: () => void; children: ReactNode }) {
  return (
    <Link
      to={to}
      aria-label={label}
      onClick={onNavigate}
      className={cn("block rounded-md px-2 py-1.5 no-underline hover:bg-sidebar-accent/70", FOCUS_RING)}
    >
      {children}
    </Link>
  );
}

function CompactCard({ summary, probeIssues, budgetWarnAt, onNavigate }: { summary: SidebarUsageSummary; probeIssues: UsageProbeIssue[]; budgetWarnAt: number; onNavigate?: () => void }) {
  const subscription = summary.subscription;
  const budget = summary.budgetOrSpend;
  const subscriptionTip = subscription ? usageCopy("구독", subscription.usedPercent) : null;
  const probePending = probeIssues.some((issue) => issue.kind === "pending");
  const probeTip = !subscription && probeIssues.length > 0 ? `구독: ${probePending ? "갱신 중" : "확인 필요"}` : null;
  const budgetTip = budget?.state === "budget" && budget.usedPercent !== null
    ? usageCopy("월간 예산", budget.usedPercent)
    : budget?.state === "spend" && budget.valueText
      ? `당월 지출: ${budget.valueText}`
      : null;
  const detail = [subscriptionTip ?? probeTip, budgetTip, summary.creditNote].filter(Boolean).join(" · ");
  return (
    <div className="shrink-0 border-t border-sidebar-border pt-2" data-testid="sidebar-usage-quota-card">
      <div className="flex justify-center">
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild>
            <Link
              to="/costs?tab=providers"
              aria-label={`사용량 · 크레딧 상세: ${detail}`}
              onClick={onNavigate}
              className={cn("flex size-9 items-center justify-center rounded-md hover:bg-sidebar-accent/70", FOCUS_RING)}
            >
              <SidebarDualRingSvg
                subscriptionUsedPercent={subscription?.usedPercent ?? null}
                budgetUsedPercent={budget?.state === "budget" ? budget.usedPercent : null}
                centerMark={subscription || probeIssues.length === 0 ? "%" : probePending ? "…" : "!"}
                warnAt={75}
                budgetWarnAt={budgetWarnAt}
              />
            </Link>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={8} className="max-w-64 space-y-1 text-xs">
            <div className="font-semibold">사용량 · 크레딧</div>
            {subscriptionTip && <div className="tabular-nums">{subscriptionTip}</div>}
            {!subscriptionTip && probeTip && <div>{probeTip}</div>}
            {budgetTip && <div className="tabular-nums">{budgetTip}</div>}
            {summary.creditNote && <div className="tabular-nums">{summary.creditNote}</div>}
          </TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

function SubscriptionRow({ summary, probeIssues, onNavigate }: { summary: SidebarUsageSummary; probeIssues: UsageProbeIssue[]; onNavigate?: () => void }) {
  const subscription = summary.subscription;
  if (!subscription) {
    if (probeIssues.length === 0) return null;
    const pending = probeIssues.some((issue) => issue.kind === "pending");
    return (
      <RowLink to="/costs?tab=providers" label="구독 한도 확인 상태 보기" onNavigate={onNavigate}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">구독 한도</span>
          <span className="text-xs font-semibold" style={{ color: pending ? "var(--pw-token-warning-text)" : "var(--pw-token-danger-text)" }}>
            {pending ? "갱신 중" : "확인 필요"}
          </span>
        </div>
        <div className="mt-0.5 truncate text-xs" style={{ color: "var(--pw-token-text-muted)" }}>
          {pending ? "프로바이더 응답 대기" : "프로바이더 응답 오류"}
        </div>
      </RowLink>
    );
  }
  const used = rounded(subscription.usedPercent);
  const provider = providerDisplayName(subscription.provider ?? "unknown");
  const windowLabel = subscription.label ?? "구독 한도";
  const label = `${provider} ${windowLabel} 사용 ${used}% · 남음 ${100 - used}% · ${severityCue(subscription.usedPercent)}`;
  return (
    <RowLink to="/costs?tab=providers" label={label} onNavigate={onNavigate}>
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-xs font-medium text-foreground" title={`${provider} · ${windowLabel}`}>
          {provider} · {windowLabel}
        </span>
        <span className={cn("shrink-0 text-xs font-semibold tabular-nums", usageSeverityTextClass(subscription.usedPercent))}>
          사용 {used}%
        </span>
      </div>
      <UsageSegmentedBarSvg usedPercent={subscription.usedPercent} embedded className="mt-1.5 h-1.5 w-full" />
    </RowLink>
  );
}

function BudgetRow({ summary, budgetWarnAt, onNavigate }: { summary: SidebarUsageSummary; budgetWarnAt: number; onNavigate?: () => void }) {
  const budget = summary.budgetOrSpend;
  if (!budget || budget.state === "empty") return null;
  if (budget.state === "spend") {
    return (
      <div className="rounded-md px-2 py-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">당월 지출</span>
          <span className="text-xs font-semibold tabular-nums text-foreground">{budget.valueText}</span>
        </div>
        <div className="mt-1 flex items-center justify-between gap-2">
          <span className="text-xs" style={{ color: "var(--pw-token-text-muted)" }}>월간 한도 없음</span>
          <Link to="/costs?tab=budgets" onClick={onNavigate} className={cn("rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline", FOCUS_RING)}>
            한도 설정
          </Link>
        </div>
      </div>
    );
  }
  if (budget.usedPercent === null) return null;
  const used = rounded(budget.usedPercent);
  return (
    <RowLink to="/costs?tab=budgets" label={`월간 예산 사용 ${used}% · 남음 ${100 - used}%${budget.valueText ? ` · ${budget.valueText}` : ""}`} onNavigate={onNavigate}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">월간 예산</span>
        <span className={cn("shrink-0 text-xs font-semibold tabular-nums", usageSeverityTextClass(budget.usedPercent, budgetWarnAt))}>
          사용 {used}%
        </span>
      </div>
      <div className="mt-0.5 truncate text-xs tabular-nums" style={{ color: "var(--pw-token-text-muted)" }}>
        {budget.valueText}
      </div>
      <UsageSegmentedBarSvg usedPercent={budget.usedPercent} warnAt={budgetWarnAt} embedded className="mt-1.5 h-1.5 w-full" />
    </RowLink>
  );
}

export interface SidebarUsageQuotaCardProps { companyId: string | null; compact: boolean; onNavigate?: () => void }

export function SidebarUsageQuotaCard({ companyId, compact, onNavigate }: SidebarUsageQuotaCardProps) {
  const monthRange = useMemo(() => getCurrentUtcMonthRange(), []);
  const keyCompanyId = companyId ?? NONE_COMPANY_ID;
  const quotaQuery = safeQuery(useQuery({
    queryKey: queryKeys.usageQuotaWindows(keyCompanyId),
    queryFn: () => companyId && typeof costsApi.quotaWindows === "function" ? costsApi.quotaWindows(companyId) : Promise.resolve([]),
    enabled: Boolean(companyId), staleTime: 60_000, refetchInterval: 300_000, retry: false,
  }));
  const dashboardQuery = safeQuery(useQuery({
    queryKey: queryKeys.dashboard(keyCompanyId),
    queryFn: () => companyId && typeof dashboardApi.summary === "function" ? dashboardApi.summary(companyId) : Promise.resolve(null),
    enabled: Boolean(companyId), retry: false,
  }));
  const budgetsQuery = safeQuery(useQuery({
    queryKey: queryKeys.budgets.overview(keyCompanyId),
    queryFn: () => companyId && typeof budgetsApi.overview === "function" ? budgetsApi.overview(companyId) : Promise.resolve(null),
    enabled: Boolean(companyId), retry: false,
  }));
  const providerQuery = safeQuery(useQuery({
    queryKey: queryKeys.usageByProvider(keyCompanyId, monthRange.from, monthRange.to),
    queryFn: () => companyId && typeof costsApi.byProvider === "function" ? costsApi.byProvider(companyId, monthRange.from, monthRange.to) : Promise.resolve([]),
    enabled: Boolean(companyId), retry: false,
  }));
  const subModel = useMemo(() => normalizeSubscriptionQuotas(quotaQuery.data), [quotaQuery.data]);
  const usageModel = useMemo(() => normalizeBudgetAndUsage({
    dashboardCosts: dashboardQuery.data, budgetsOverview: budgetsQuery.data, byProvider: providerQuery.data,
  }), [dashboardQuery.data, budgetsQuery.data, providerQuery.data]);
  const budgetWarnAt = usageModel.monthlyBudget.warnPercent ?? 80;
  const summary = useMemo(() => summarizeForSidebar(subModel, usageModel), [subModel, usageModel]);
  const displaySummary = useMemo(() => {
    const credit = subModel.creditPools.find((pool) => pool.state !== "disabled") ?? subModel.creditPools[0];
    return credit?.valueLabel ? { ...summary, creditNote: `${providerDisplayName(credit.provider)} ${credit.label}: ${credit.valueLabel}` } : summary;
  }, [summary, subModel.creditPools]);
  const [pollCount, setPollCount] = useState(0);
  const refetchQuota = quotaQuery.refetch;

  useEffect(() => {
    setPollCount(0);
  }, [keyCompanyId, subModel.hasPendingRefresh]);

  useEffect(() => {
    if (!subModel.hasPendingRefresh || pollCount >= REFRESH_POLL_LIMIT) return;
    const timer = window.setTimeout(() => {
      setPollCount((count) => count + 1);
      if (typeof refetchQuota === "function") void refetchQuota();
    }, REFRESH_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [keyCompanyId, subModel.hasPendingRefresh, pollCount, refetchQuota]);

  if (!companyId) return null;
  const someDataLoaded = [quotaQuery.data, dashboardQuery.data, budgetsQuery.data, providerQuery.data].some((data) => data !== undefined);
  if (!someDataLoaded) return null;
  if (!summary.hasAnyData && subModel.probeIssues.length === 0) {
    if (compact) return null;
    return (
      <div className="shrink-0 border-t border-sidebar-border pt-2" data-testid="sidebar-usage-quota-card">
        <Link to="/costs?tab=budgets" onClick={onNavigate} className={cn("block truncate rounded-md px-2 py-1.5 text-xs font-medium text-foreground no-underline hover:bg-sidebar-accent/70", FOCUS_RING)}>
          사용량 · 예산 설정
        </Link>
      </div>
    );
  }
  if (compact) return <CompactCard summary={displaySummary} probeIssues={subModel.probeIssues} budgetWarnAt={budgetWarnAt} onNavigate={onNavigate} />;
  return (
    <div className="shrink-0 border-t border-sidebar-border pt-2" data-testid="sidebar-usage-quota-card">
      <div className="flex items-center justify-between gap-2 px-2">
        <span className="text-xs font-semibold text-foreground">사용량 · 크레딧</span>
        <Link to="/costs?tab=providers" onClick={onNavigate} className={cn("rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline", FOCUS_RING)}>
          상세
        </Link>
      </div>
      <div className="mt-1.5 flex flex-col gap-1">
        <SubscriptionRow summary={displaySummary} probeIssues={subModel.probeIssues} onNavigate={onNavigate} />
        <BudgetRow summary={displaySummary} budgetWarnAt={budgetWarnAt} onNavigate={onNavigate} />
        {displaySummary.creditNote && (
          <p className="truncate px-2 pb-1 text-xs tabular-nums" style={{ color: "var(--pw-token-text-muted)" }} title={displaySummary.creditNote}>
            {displaySummary.creditNote}
          </p>
        )}
      </div>
    </div>
  );
}
