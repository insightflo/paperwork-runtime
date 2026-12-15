export interface UsageRateWindow { provider: string; label: string; usedPercent: number; resetsAt: string | null; valueLabel: string | null; detail: string | null }
export interface UsageCreditPool { provider: string; label: string; state: "enabled" | "disabled" | "balance_only"; usedPercent: number | null; usedUsd: number | null; limitUsd: number | null; remainingUsd: number | null; valueLabel: string | null; detail: string | null }
export interface UsageProbeIssue { provider: string; source: string | null; kind: "pending" | "error"; error: string }
export interface SubscriptionQuotaModel { rateWindows: UsageRateWindow[]; creditPools: UsageCreditPool[]; probeIssues: UsageProbeIssue[]; probeErrors: UsageProbeIssue[]; hasPendingRefresh: boolean; peakPercent: number | null; peakWindow: UsageRateWindow | null }
export interface MonthlyBudgetModel { source: "policy" | "dashboard" | "none"; spendCents: number | null; budgetCents: number | null; remainingCents: number | null; utilizationPercent: number | null; warnPercent: number | null; status: "ok" | "warning" | "hard_stop" | "unknown" }
export interface BudgetAlertPolicy { policyId: string; scopeType: "agent" | "project"; scopeId: string; scopeName: string; utilizationPercent: number; status: "warning" | "hard_stop" }
export interface ProviderUsageAggregate { provider: string; meteredCostCents: number; apiRunCount: number; subscriptionRunCount: number; totalTokens: number; mode: "subscription" | "api" | "hybrid"; sharePercent: number }
export interface FinanceLedgerModel { hasEvents: boolean; debitCents: number; creditCents: number; netCents: number; estimatedDebitCents: number; eventCount: number; topBillers: Array<{ biller: string; debitCents: number; creditCents: number; netCents: number; estimatedDebitCents: number; eventCount: number }> }
export interface BudgetAndUsageModel { monthlyBudget: MonthlyBudgetModel; alertPolicies: BudgetAlertPolicy[]; providerUsage: ProviderUsageAggregate[]; financeLedger: FinanceLedgerModel }
export interface SidebarUsageSummary {
  hasAnyData: boolean;
  subscription: { usedPercent: number; remainingPercent: number; provider: string | null; label: string | null; severity: "ok" | "warning" | "danger" } | null;
  budgetOrSpend: { usedPercent: number | null; remainingPercent: number | null; spendCents: number | null; budgetCents: number | null; severity: "ok" | "warning" | "danger" | "unknown" } | null;
  creditNote: string | null;
}

type Rec = Record<string, unknown>;
const isRecord = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);
const finiteNumber = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const numberOrZero = (value: unknown): number => finiteNumber(value) ?? 0;
const textOrNull = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));
const severityOf = (percent: number | null): "ok" | "warning" | "danger" | "unknown" =>
  percent === null ? "unknown" : percent >= 90 ? "danger" : percent >= 75 ? "warning" : "ok";

export function getCurrentUtcMonthRange(now: Date = new Date()): { from: string; to: string } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    from: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)).toISOString(),
    to: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0) - 1).toISOString(),
  };
}

export function parseDollarRatio(valueLabel: string | null | undefined): { usedUsd: number; limitUsd: number; usedPercent: number } | null {
  if (!valueLabel) return null;
  const match = valueLabel.match(/\$\s*([0-9][0-9,]*(?:\.\d+)?)\s*\/\s*\$\s*([0-9][0-9,]*(?:\.\d+)?)/);
  if (!match) return null;
  const usedUsd = Number(match[1]!.replace(/,/g, ""));
  const limitUsd = Number(match[2]!.replace(/,/g, ""));
  if (!Number.isFinite(usedUsd) || !Number.isFinite(limitUsd) || limitUsd <= 0) return null;
  return { usedUsd, limitUsd, usedPercent: clampPercent((usedUsd / limitUsd) * 100) };
}

export function parseRemainingDollar(valueLabel: string | null | undefined): number | null {
  const match = valueLabel?.match(/\$\s*([0-9][0-9,]*(?:\.\d+)?)\s+remaining\b/i);
  if (!match) return null;
  const remaining = Number(match[1]!.replace(/,/g, ""));
  return Number.isFinite(remaining) ? remaining : null;
}

export function isQuotaRefreshPendingError(error: string | null | undefined): boolean {
  return typeof error === "string" && /quota refresh in progress/i.test(error);
}

function normalizeCreditPool(provider: string, label: string, usedPercent: number | null, valueLabel: string | null, detail: string | null): UsageCreditPool {
  const ratio = parseDollarRatio(valueLabel);
  const remainingUsd = parseRemainingDollar(valueLabel);
  const state: UsageCreditPool["state"] = usedPercent !== null || ratio ? "enabled" : remainingUsd !== null ? "balance_only" : "disabled";
  const percent = usedPercent ?? ratio?.usedPercent ?? null;
  return { provider, label, state, usedPercent: percent, usedUsd: ratio?.usedUsd ?? null, limitUsd: ratio?.limitUsd ?? null, remainingUsd, valueLabel, detail };
}

const isCreditWindow = (label: string): boolean => /extra usage/i.test(label) || /\bcredits?\b/i.test(label);

export function normalizeSubscriptionQuotas(results: unknown): SubscriptionQuotaModel {
  const rateWindows: UsageRateWindow[] = [];
  const creditPools: UsageCreditPool[] = [];
  const probeIssues: UsageProbeIssue[] = [];
  let hasPendingRefresh = false;
  for (const item of Array.isArray(results) ? results : []) {
    if (!isRecord(item)) continue;
    const provider = textOrNull(item.provider) ?? "unknown";
    if (item.ok !== true) {
      const error = textOrNull(item.error) ?? "quota probe failed";
      const pending = isQuotaRefreshPendingError(error);
      hasPendingRefresh = hasPendingRefresh || pending;
      probeIssues.push({ provider, source: textOrNull(item.source), kind: pending ? "pending" : "error", error });
      continue;
    }
    for (const rawWindow of Array.isArray(item.windows) ? item.windows : []) {
      if (!isRecord(rawWindow)) continue;
      const label = textOrNull(rawWindow.label) ?? "unknown";
      const rawPercent = finiteNumber(rawWindow.usedPercent);
      const usedPercent = rawPercent === null ? null : clampPercent(rawPercent);
      const valueLabel = textOrNull(rawWindow.valueLabel);
      const detail = textOrNull(rawWindow.detail);
      if (isCreditWindow(label)) creditPools.push(normalizeCreditPool(provider, label, usedPercent, valueLabel, detail));
      else if (usedPercent !== null) rateWindows.push({ provider, label, usedPercent, resetsAt: textOrNull(rawWindow.resetsAt), valueLabel, detail });
    }
  }
  rateWindows.sort((a, b) => b.usedPercent - a.usedPercent || a.provider.localeCompare(b.provider) || a.label.localeCompare(b.label));
  const peakWindow = rateWindows[0] ?? null;
  return { rateWindows, creditPools, probeIssues, probeErrors: probeIssues.filter((issue) => issue.kind === "error"), hasPendingRefresh, peakPercent: peakWindow?.usedPercent ?? null, peakWindow };
}

function normalizeMonthlyBudget(dashboardCosts: unknown, budgetsOverview: unknown): MonthlyBudgetModel {
  const policies = isRecord(budgetsOverview) && Array.isArray(budgetsOverview.policies) ? budgetsOverview.policies : [];
  const policy = policies.find((row): row is Rec => isRecord(row) && row.isActive === true && row.scopeType === "company" && row.windowKind === "calendar_month_utc" && row.metric === "billed_cents");
  if (policy) {
    const spend = finiteNumber(policy.observedAmount);
    const budget = finiteNumber(policy.amount);
    return {
      source: "policy", spendCents: spend, budgetCents: budget, remainingCents: finiteNumber(policy.remainingAmount),
      utilizationPercent: finiteNumber(policy.utilizationPercent) ?? (spend !== null && budget ? clampPercent((spend / budget) * 100) : null),
      warnPercent: finiteNumber(policy.warnPercent),
      status: policy.status === "warning" || policy.status === "hard_stop" || policy.status === "ok" ? policy.status : "unknown",
    };
  }
  const costs = isRecord(dashboardCosts) ? (isRecord(dashboardCosts.costs) ? dashboardCosts.costs : dashboardCosts) : null;
  const spend = costs ? finiteNumber(costs.monthSpendCents) : null;
  const budget = costs ? finiteNumber(costs.monthBudgetCents) : null;
  const utilization = costs ? finiteNumber(costs.monthUtilizationPercent) : null;
  if (spend === null && budget === null && utilization === null) {
    return { source: "none", spendCents: null, budgetCents: null, remainingCents: null, utilizationPercent: null, warnPercent: null, status: "unknown" };
  }
  return {
    source: "dashboard", spendCents: spend, budgetCents: budget,
    remainingCents: spend !== null && budget !== null ? budget - spend : null,
    utilizationPercent: utilization ?? (spend !== null && budget ? clampPercent((spend / budget) * 100) : null),
    warnPercent: null, status: "unknown",
  };
}

function normalizeAlertPolicies(budgetsOverview: unknown): BudgetAlertPolicy[] {
  const policies = isRecord(budgetsOverview) && Array.isArray(budgetsOverview.policies) ? budgetsOverview.policies : [];
  return policies.flatMap((row) => {
    if (!isRecord(row)) return [];
    const scopeType: BudgetAlertPolicy["scopeType"] | null = row.scopeType === "agent" ? "agent" : row.scopeType === "project" ? "project" : null;
    const status: BudgetAlertPolicy["status"] | null = row.status === "warning" ? "warning" : row.status === "hard_stop" ? "hard_stop" : null;
    if (!scopeType || !status) return [];
    return [{
      policyId: textOrNull(row.policyId) ?? "", scopeType, scopeId: textOrNull(row.scopeId) ?? "",
      scopeName: textOrNull(row.scopeName) ?? scopeType, utilizationPercent: clampPercent(numberOrZero(row.utilizationPercent)), status,
    }];
  }).sort((a, b) => b.utilizationPercent - a.utilizationPercent || a.scopeName.localeCompare(b.scopeName));
}

function normalizeProviderUsage(byProvider: unknown): ProviderUsageAggregate[] {
  type Group = { meteredCostCents: number; apiRunCount: number; subscriptionRunCount: number; totalTokens: number; sawApi: boolean; sawSubscription: boolean };
  const groups = new Map<string, Group>();
  for (const row of Array.isArray(byProvider) ? byProvider : []) {
    if (!isRecord(row)) continue;
    const provider = textOrNull(row.provider) ?? "unknown";
    const current = groups.get(provider) ?? { meteredCostCents: 0, apiRunCount: 0, subscriptionRunCount: 0, totalTokens: 0, sawApi: false, sawSubscription: false };
    const genericTokens = numberOrZero(row.inputTokens) + numberOrZero(row.cachedInputTokens) + numberOrZero(row.outputTokens);
    const subscriptionTokens = numberOrZero(row.subscriptionInputTokens) + numberOrZero(row.subscriptionCachedInputTokens) + numberOrZero(row.subscriptionOutputTokens);
    current.meteredCostCents += numberOrZero(row.costCents);
    current.apiRunCount += numberOrZero(row.apiRunCount);
    current.subscriptionRunCount += numberOrZero(row.subscriptionRunCount);
    current.totalTokens += genericTokens > 0 ? genericTokens : subscriptionTokens;
    current.sawApi ||= row.billingType === "metered_api" || row.billingType === "credits" || numberOrZero(row.apiRunCount) > 0;
    current.sawSubscription ||= row.billingType === "subscription_included" || row.billingType === "subscription_overage" || numberOrZero(row.subscriptionRunCount) > 0;
    groups.set(provider, current);
  }
  const totalCost = Array.from(groups.values()).reduce((sum, row) => sum + row.meteredCostCents, 0);
  return Array.from(groups.entries()).map(([provider, row]) => {
    const hasApi = row.apiRunCount > 0 || (row.subscriptionRunCount === 0 && row.sawApi);
    const hasSubscription = row.subscriptionRunCount > 0 || (row.apiRunCount === 0 && row.sawSubscription);
    const mode: ProviderUsageAggregate["mode"] = hasApi && hasSubscription ? "hybrid" : hasSubscription ? "subscription" : "api";
    return {
      provider, meteredCostCents: row.meteredCostCents, apiRunCount: row.apiRunCount, subscriptionRunCount: row.subscriptionRunCount,
      totalTokens: row.totalTokens, mode,
      sharePercent: totalCost > 0 ? Math.round((row.meteredCostCents / totalCost) * 1000) / 10 : 0,
    };
  }).sort((a, b) => b.meteredCostCents - a.meteredCostCents || a.provider.localeCompare(b.provider));
}

function normalizeFinanceLedger(financeSummary: unknown, financeByBiller: unknown): FinanceLedgerModel {
  const empty: FinanceLedgerModel = { hasEvents: false, debitCents: 0, creditCents: 0, netCents: 0, estimatedDebitCents: 0, eventCount: 0, topBillers: [] };
  if (!isRecord(financeSummary) || numberOrZero(financeSummary.eventCount) <= 0) return empty;
  const topBillers = (Array.isArray(financeByBiller) ? financeByBiller : []).flatMap((row) => {
    if (!isRecord(row) || numberOrZero(row.eventCount) <= 0) return [];
    return [{ biller: textOrNull(row.biller) ?? "unknown", debitCents: numberOrZero(row.debitCents), creditCents: numberOrZero(row.creditCents), netCents: numberOrZero(row.netCents), estimatedDebitCents: numberOrZero(row.estimatedDebitCents), eventCount: numberOrZero(row.eventCount) }];
  }).sort((a, b) => b.debitCents - a.debitCents || a.biller.localeCompare(b.biller)).slice(0, 5);
  return {
    hasEvents: true, debitCents: numberOrZero(financeSummary.debitCents), creditCents: numberOrZero(financeSummary.creditCents),
    netCents: numberOrZero(financeSummary.netCents), estimatedDebitCents: numberOrZero(financeSummary.estimatedDebitCents),
    eventCount: numberOrZero(financeSummary.eventCount), topBillers,
  };
}

export function normalizeBudgetAndUsage(input: { dashboardCosts?: unknown; budgetsOverview?: unknown; financeSummary?: unknown; financeByBiller?: unknown; byProvider?: unknown }): BudgetAndUsageModel {
  const safeInput = isRecord(input) ? input : {};
  return {
    monthlyBudget: normalizeMonthlyBudget(safeInput.dashboardCosts, safeInput.budgetsOverview),
    alertPolicies: normalizeAlertPolicies(safeInput.budgetsOverview),
    providerUsage: normalizeProviderUsage(safeInput.byProvider),
    financeLedger: normalizeFinanceLedger(safeInput.financeSummary, safeInput.financeByBiller),
  };
}

export function summarizeForSidebar(sub: SubscriptionQuotaModel | null | undefined, usage: BudgetAndUsageModel | null | undefined): SidebarUsageSummary {
  const peak = sub?.peakWindow ?? null;
  const subscription = peak ? {
    usedPercent: peak.usedPercent, remainingPercent: clampPercent(100 - peak.usedPercent), provider: peak.provider, label: peak.label,
    severity: severityOf(peak.usedPercent) as "ok" | "warning" | "danger",
  } : null;
  const monthly = usage?.monthlyBudget ?? null;
  const providerSpendCents = usage?.providerUsage.reduce((sum, row) => sum + row.meteredCostCents, 0) ?? 0;
  const budgetOrSpend = monthly && monthly.source !== "none" ? {
    usedPercent: monthly.utilizationPercent,
    remainingPercent: monthly.utilizationPercent === null ? null : clampPercent(100 - monthly.utilizationPercent),
    spendCents: monthly.spendCents, budgetCents: monthly.budgetCents, severity: severityOf(monthly.utilizationPercent),
  } : providerSpendCents > 0 ? {
    usedPercent: null, remainingPercent: null, spendCents: providerSpendCents, budgetCents: null, severity: "unknown" as const,
  } : null;
  const credit = sub?.creditPools.find((pool) => pool.state !== "disabled") ?? sub?.creditPools[0] ?? null;
  const creditNote = credit?.valueLabel ? `${credit.provider} ${credit.label}: ${credit.valueLabel}` : null;
  return {
    hasAnyData: Boolean(subscription || budgetOrSpend || creditNote || usage?.providerUsage.length || usage?.financeLedger.hasEvents),
    subscription, budgetOrSpend, creditNote,
  };
}
