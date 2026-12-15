import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import * as reactQuery from "@tanstack/react-query";
import type { DashboardSummary, ProviderQuotaResult } from "@paperwork/shared";
import { Link } from "@/lib/router";
import { budgetsApi } from "../../api/budgets";
import { costsApi } from "../../api/costs";
import { queryKeys } from "../../lib/queryKeys";
import { cn, formatCents, formatTokens, providerDisplayName } from "../../lib/utils";
import { getCurrentUtcMonthRange, normalizeBudgetAndUsage, normalizeSubscriptionQuotas, type UsageCreditPool } from "../../lib/usage-quota-model";
import { UsageArcGaugeSvg, UsageSegmentedBarSvg, usageSeverityTextClass } from "../usage/UsageLimitSvgPrimitives";

export interface ApiCreditUsagePanelProps {
  companyId: string;
  dashboardCosts?: DashboardSummary["costs"] | null;
  quotas?: ProviderQuotaResult[]; quotasLoading?: boolean; className?: string;
}

const CARD_CLASS = "tactile-card min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs tabular-nums";
const LINK_CLASS = "rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const MUTED_BOX_CLASS = "rounded-md border border-border bg-muted/45 px-3 py-2";
const MAX_QUOTA_POLLS = 3;
const QUOTA_POLL_MS = 2_500;

function resolveOptionalUseQueryClient(): (() => { setQueryData: (queryKey: readonly unknown[], updater: unknown) => unknown }) | null {
  try {
    const fn = (reactQuery as Record<string, unknown>)["useQueryClient"];
    return typeof fn === "function" ? (fn as () => { setQueryData: (queryKey: readonly unknown[], updater: unknown) => unknown }) : null;
  } catch {
    return null;
  }
}
const optionalUseQueryClient = resolveOptionalUseQueryClient();

const PANEL_PROVIDER_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex" };
const panelProviderName = (provider: string) => PANEL_PROVIDER_NAMES[provider.toLowerCase()] ?? providerDisplayName(provider);

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function modeLabel(mode: "subscription" | "api" | "hybrid"): string {
  if (mode === "subscription") return "구독";
  if (mode === "api") return "API";
  return "혼합";
}

function CreditPoolRow({ pool }: { pool: UsageCreditPool }) {
  const provider = panelProviderName(pool.provider);
  const isBalance = pool.kind === "credits_balance";
  return (
    <div className="min-w-0 rounded-md border border-border bg-muted/35 px-2.5 py-2">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <p className="min-w-0 truncate text-xs font-medium text-foreground">{provider} {pool.label}</p>
        {isBalance ? (
          <span className="shrink-0 rounded border border-[var(--pw-token-accent)]/40 bg-[var(--pw-token-accent-soft)] px-1.5 py-0.5 font-mono text-xs font-semibold text-[var(--pw-token-accent-text)]">
            {pool.remainingUsd !== null ? `${formatUsd(pool.remainingUsd)} 남음` : pool.valueLabel ?? "잔액 확인"}
          </span>
        ) : pool.state === "disabled" ? (
          <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">비활성</span>
        ) : (
          <span className={cn("shrink-0 font-mono text-xs font-semibold", usageSeverityTextClass(pool.usedPercent))}>
            {pool.usedPercent !== null ? `${Math.round(pool.usedPercent)}%` : "확인 필요"}
          </span>
        )}
      </div>
      {!isBalance && pool.state === "enabled" && pool.usedPercent !== null && (
        <UsageSegmentedBarSvg className="mt-2 h-2" usedPercent={pool.usedPercent} label={`${provider} ${pool.label}`} />
      )}
      {pool.valueLabel && <p className="mt-1 truncate text-xs text-muted-foreground">{pool.valueLabel}</p>}
    </div>
  );
}

export function ApiCreditUsagePanel({ companyId, dashboardCosts, quotas, quotasLoading = false, className }: ApiCreditUsagePanelProps) {
  const monthRange = useMemo(() => getCurrentUtcMonthRange(), []);
  const queryClient = optionalUseQueryClient ? optionalUseQueryClient() : null;
  const [refreshing, setRefreshing] = useState(false);
  const retryCountRef = useRef(0);

  const byProviderQuery = useQuery({
    queryKey: queryKeys.usageByProvider(companyId, monthRange.from, monthRange.to),
    queryFn: () => typeof costsApi.byProvider === "function" ? costsApi.byProvider(companyId, monthRange.from, monthRange.to) : Promise.resolve([]),
    staleTime: 60_000, retry: false,
  });
  const financeSummaryQuery = useQuery({
    queryKey: queryKeys.financeSummary(companyId, monthRange.from, monthRange.to),
    queryFn: () => typeof costsApi.financeSummary === "function" ? costsApi.financeSummary(companyId, monthRange.from, monthRange.to) : Promise.resolve(null),
    staleTime: 60_000, retry: false,
  });
  const financeByBillerQuery = useQuery({
    queryKey: queryKeys.financeByBiller(companyId, monthRange.from, monthRange.to),
    queryFn: () => typeof costsApi.financeByBiller === "function" ? costsApi.financeByBiller(companyId, monthRange.from, monthRange.to) : Promise.resolve([]),
    staleTime: 60_000, retry: false,
  });
  const budgetsQuery = useQuery({
    queryKey: queryKeys.budgets.overview(companyId),
    queryFn: () => typeof budgetsApi.overview === "function" ? budgetsApi.overview(companyId) : Promise.resolve({ companyId, policies: [], activeIncidents: [], pausedAgentCount: 0, pausedProjectCount: 0, pendingApprovalCount: 0 }),
    staleTime: 60_000, retry: false,
  });

  const subModel = useMemo(() => normalizeSubscriptionQuotas(quotas), [quotas]);
  const usageModel = useMemo(() => normalizeBudgetAndUsage({
    dashboardCosts,
    budgetsOverview: budgetsQuery.data,
    financeSummary: financeSummaryQuery.data,
    financeByBiller: financeByBillerQuery.data,
    byProvider: byProviderQuery.data,
  }), [dashboardCosts, budgetsQuery.data, financeSummaryQuery.data, financeByBillerQuery.data, byProviderQuery.data]);

  useEffect(() => {
    retryCountRef.current = 0;
    if (!subModel.hasPendingRefresh) return;
    if (!queryClient || typeof costsApi.quotaWindows !== "function" || retryCountRef.current >= MAX_QUOTA_POLLS) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      if (cancelled || retryCountRef.current >= MAX_QUOTA_POLLS) return;
      retryCountRef.current += 1;
      void costsApi.quotaWindows(companyId).then((fresh) => {
        if (cancelled) return;
        queryClient.setQueryData(queryKeys.usageQuotaWindows(companyId), fresh);
        if (normalizeSubscriptionQuotas(fresh).hasPendingRefresh && retryCountRef.current < MAX_QUOTA_POLLS) {
          timer = setTimeout(poll, QUOTA_POLL_MS);
        }
      }).catch(() => {
        if (!cancelled && retryCountRef.current < MAX_QUOTA_POLLS) timer = setTimeout(poll, QUOTA_POLL_MS);
      });
    };
    timer = setTimeout(poll, QUOTA_POLL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [companyId, queryClient, subModel.hasPendingRefresh]);

  const handleRefresh = () => {
    if (typeof costsApi.quotaWindows !== "function") return;
    setRefreshing(true);
    void costsApi.quotaWindows(companyId, { refresh: true }).then((fresh) => {
      queryClient?.setQueryData(queryKeys.usageQuotaWindows(companyId), fresh);
    }).catch(() => undefined).finally(() => setRefreshing(false));
  };

  const monthly = usageModel.monthlyBudget;
  const peak = subModel.peakWindow;
  const peakNote = subModel.hasPendingRefresh
    ? "쿼터 갱신 중 · 잠시 후 자동 확인"
    : subModel.probeErrors.length > 0
      ? "일부 프로바이더 조회 오류"
      : peak
        ? `${panelProviderName(peak.provider)} · ${peak.label}`
        : quotasLoading
          ? "구독 한도 확인 중"
          : "구독 한도 데이터 없음";
  const budgetValue = monthly.status === "unlimited"
    ? `무제한 · 당월 ${formatCents(monthly.spendCents ?? 0)}`
    : monthly.spendCents !== null && monthly.budgetCents !== null
      ? `${formatCents(monthly.spendCents)} / ${formatCents(monthly.budgetCents)}`
      : monthly.spendCents !== null
        ? `당월 ${formatCents(monthly.spendCents)}`
        : "예산 데이터 없음";
  const providers = usageModel.providerUsage.slice(0, 5);
  const hasProbeError = subModel.probeIssues.some((issue) => issue.kind === "error");

  return (
    <section className={cn(CARD_CLASS, className)} aria-label="구독 및 API 사용량 한도와 크레딧" data-testid="api-credit-usage-panel">
      <header className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-balance text-sm font-semibold text-foreground">구독 · API 사용량 한도 및 크레딧</h3>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Link to="/costs?tab=providers" className={LINK_CLASS}>프로바이더 상세</Link>
            <Link to="/costs?tab=budgets" className={LINK_CLASS}>예산 설정</Link>
          </div>
        </div>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={refreshing}
          aria-label="쿼터 새로고침"
          className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
        >
          {refreshing ? "갱신 중" : "새로고침"}
        </button>
      </header>

      <div className="mt-4 grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="min-w-0 space-y-3 lg:col-span-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className={MUTED_BOX_CLASS}>
              <UsageArcGaugeSvg className="mx-auto" usedPercent={subModel.peakPercent} label="구독 한도 피크" />
              <p className="mt-1 text-center text-xs font-medium text-foreground">구독 한도 피크</p>
              <p className="mt-0.5 truncate text-center text-xs text-muted-foreground">{peakNote}</p>
            </div>
            <div className={MUTED_BOX_CLASS}>
              <UsageArcGaugeSvg className="mx-auto" usedPercent={monthly.utilizationPercent} warnAt={monthly.warnPercent ?? 80} label="월간 예산 한도" />
              <p className="mt-1 text-center text-xs font-medium text-foreground">월간 예산 한도</p>
              <p className="mt-0.5 truncate text-center text-xs text-muted-foreground">{budgetValue}</p>
              {monthly.status === "unlimited" && (
                <p className="mt-1 text-center"><Link to="/costs?tab=budgets" className={LINK_CLASS}>예산 설정</Link></p>
              )}
            </div>
          </div>

          {subModel.creditPools.length > 0 && (
            <div className="space-y-2" aria-label="프로바이더 크레딧 풀">
              {subModel.creditPools.map((pool, index) => <CreditPoolRow key={`${pool.provider}:${pool.label}:${index}`} pool={pool} />)}
            </div>
          )}

          {usageModel.financeLedger.hasEvents && (
            <div className="rounded-md border border-border bg-muted/35 px-3 py-2">
              <p className="text-xs font-semibold text-foreground">재무 원장 (당월)</p>
              <dl className="mt-2 grid grid-cols-3 gap-2 text-xs">
                <div><dt className="text-muted-foreground">청구 차변</dt><dd className="mt-0.5 font-mono font-semibold text-foreground">{formatCents(usageModel.financeLedger.debitCents)}</dd></div>
                <div><dt className="text-muted-foreground">크레딧 대변</dt><dd className="mt-0.5 font-mono font-semibold text-foreground">{formatCents(usageModel.financeLedger.creditCents)}</dd></div>
                <div><dt className="text-muted-foreground">순액</dt><dd className="mt-0.5 font-mono font-semibold text-foreground">{formatCents(usageModel.financeLedger.netCents)}</dd></div>
              </dl>
            </div>
          )}
        </div>

        <div className="min-w-0 space-y-3 lg:col-span-7">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-foreground">당월 공급자별 구독 · API 사용량</h4>
            <span className="text-xs text-muted-foreground">상위 {providers.length}개</span>
          </div>

          {subModel.probeIssues.length > 0 && (
            <div role={hasProbeError ? "alert" : "status"} className="flex flex-wrap gap-1.5 rounded-md border border-[var(--pw-token-warning)]/50 px-2.5 py-2 text-xs">
              {subModel.probeIssues.slice(0, 4).map((issue) => (
                <span key={`${issue.provider}:${issue.kind}`} className={cn("rounded border px-1.5 py-0.5", issue.kind === "pending" ? "border-[var(--pw-token-warning)] text-[var(--pw-token-warning-text)]" : "border-[var(--pw-token-danger)] text-[var(--pw-token-danger-text)]")}>
                  {panelProviderName(issue.provider)} {issue.kind === "pending" ? "갱신 중" : "조회 오류"}
                </span>
              ))}
            </div>
          )}

          {usageModel.alertPolicies.length > 0 && (
            <div className="flex flex-wrap gap-1.5" aria-label="예산 경고 정책">
              {usageModel.alertPolicies.slice(0, 4).map((policy) => (
                <span key={policy.policyId || `${policy.scopeType}:${policy.scopeId}`} className={cn("rounded border px-1.5 py-0.5 text-xs font-medium", policy.status === "hard_stop" ? "border-[var(--pw-token-danger)] text-[var(--pw-token-danger-text)]" : "border-[var(--pw-token-warning)] text-[var(--pw-token-warning-text)]")}>
                  {policy.scopeType === "agent" ? "에이전트" : "프로젝트"} {policy.scopeName} · {policy.status === "hard_stop" ? "하드 스톱" : "경고"} {Math.round(policy.utilizationPercent)}%
                </span>
              ))}
            </div>
          )}

          {providers.length === 0 ? (
            <div className="rounded-md border border-dashed border-border bg-muted/35 px-3 py-4 text-center">
              <p className="text-pretty text-sm text-muted-foreground">당월 공급자별 사용량 데이터가 없습니다.</p>
              <Link to="/costs?tab=providers" className={cn(LINK_CLASS, "mt-2 inline-block")}>프로바이더 연결·확인</Link>
            </div>
          ) : (
            <ul className="space-y-2">
              {providers.map((row) => {
                const provider = panelProviderName(row.provider);
                return (
                  <li key={row.provider} className="rounded-md border border-border bg-muted/35 px-3 py-2">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <p className="min-w-0 truncate text-sm font-medium text-foreground">{provider}</p>
                        <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">{modeLabel(row.mode)}</span>
                      </div>
                      <p className="shrink-0 font-mono text-xs font-semibold text-foreground">{formatCents(row.meteredCostCents)} · {formatTokens(row.totalTokens)} tok</p>
                    </div>
                    <UsageSegmentedBarSvg className="mt-2 h-2" usedPercent={row.sharePercent} label={`${provider} 당월 비용 비중`} />
                    <p className="mt-1 text-xs text-muted-foreground">당월 비용 비중 {row.sharePercent.toFixed(1)}%</p>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
