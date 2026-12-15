import { formatCents } from "./utils";

export interface UsageRateWindow { provider: string; label: string; usedPercent: number; resetsAt: string | null; valueLabel: string | null; detail: string | null }
export interface UsageCreditPool { provider: string; label: string; kind: "extra_usage" | "credits_balance"; state: "enabled" | "disabled" | "balance_only"; usedPercent: number | null; usedUsd: number | null; limitUsd: number | null; remainingUsd: number | null; valueLabel: string | null; detail: string | null }
export interface UsageProbeIssue { provider: string; source: string | null; kind: "pending" | "error"; error: string }
export interface SubscriptionQuotaModel { rateWindows: UsageRateWindow[]; creditPools: UsageCreditPool[]; probeIssues: UsageProbeIssue[]; probeErrors: UsageProbeIssue[]; hasPendingRefresh: boolean; peakPercent: number | null; peakWindow: UsageRateWindow | null }
export interface MonthlyBudgetModel { source: "policy" | "dashboard" | "none"; spendCents: number | null; budgetCents: number | null; remainingCents: number | null; utilizationPercent: number | null; warnPercent: number | null; status: "ok" | "warning" | "hard_stop" | "unlimited" | "unknown" }
export interface BudgetAlertPolicy { policyId: string; scopeType: "agent" | "project"; scopeId: string; scopeName: string; utilizationPercent: number; status: "warning" | "hard_stop" }
export interface ProviderUsageAggregate { provider: string; meteredCostCents: number; apiRunCount: number; subscriptionRunCount: number; totalTokens: number; mode: "subscription" | "api" | "hybrid"; sharePercent: number }
export interface FinanceLedgerModel { hasEvents: boolean; debitCents: number; creditCents: number; netCents: number; estimatedDebitCents: number; eventCount: number; topBillers: Array<{ biller: string; debitCents: number; creditCents: number; netCents: number; estimatedDebitCents: number; eventCount: number }> }
export interface BudgetAndUsageModel { monthlyBudget: MonthlyBudgetModel; alertPolicies: BudgetAlertPolicy[]; providerUsage: ProviderUsageAggregate[]; financeLedger: FinanceLedgerModel }
export interface SidebarUsageSummary {
  hasAnyData: boolean;
  subscription: { usedPercent: number; remainingPercent: number; provider: string | null; label: string | null; severity: "ok" | "warning" | "danger" } | null;
  budgetOrSpend: { state: "empty" | "spend" | "budget"; usedPercent: number | null; remainingPercent: number | null; spendCents: number | null; budgetCents: number | null; valueText: string | null; severity: "ok" | "warning" | "danger" | "unknown" } | null;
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
const CURRENCY = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
const DOLLAR_RATIO = new RegExp(`^\\s*\\$\\s*(${CURRENCY})\\s*/\\s*\\$\\s*(${CURRENCY})\\s*$`);
const REMAINING_DOLLAR = new RegExp(`^\\s*\\$\\s*(${CURRENCY})\\s+remaining\\s*$`, "i");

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
  const match = valueLabel.match(DOLLAR_RATIO);
  if (!match) return null;
  const usedUsd = Number(match[1]!.replace(/,/g, ""));
  const limitUsd = Number(match[2]!.replace(/,/g, ""));
  if (!Number.isFinite(usedUsd) || !Number.isFinite(limitUsd) || limitUsd <= 0) return null;
  return { usedUsd, limitUsd, usedPercent: clampPercent((usedUsd / limitUsd) * 100) };
}

export function parseRemainingDollar(valueLabel: string | null | undefined): number | null {
  const match = valueLabel?.match(REMAINING_DOLLAR);
  if (!match) return null;
  const remaining = Number(match[1]!.replace(/,/g, ""));
  return Number.isFinite(remaining) ? remaining : null;
}

export function isQuotaRefreshPendingError(error: string | null | undefined): boolean {
  return typeof error === "string" && /quota refresh in progress/i.test(error);
}

function normalizeCreditPool(provider: string, label: string, usedPercent: number | null, valueLabel: string | null, detail: string | null): UsageCreditPool {
  const remainingUsd = parseRemainingDollar(valueLabel);
  if (/credit/i.test(label)) {
    return { provider, label, kind: "credits_balance", state: "balance_only", usedPercent: null, usedUsd: null, limitUsd: null, remainingUsd, valueLabel, detail };
  }
  const ratio = parseDollarRatio(valueLabel);
  const state: UsageCreditPool["state"] = usedPercent !== null || ratio ? "enabled" : remainingUsd !== null ? "balance_only" : "disabled";
  const percent = usedPercent ?? ratio?.usedPercent ?? null;
  return { provider, label, kind: "extra_usage", state, usedPercent: percent, usedUsd: ratio?.usedUsd ?? null, limitUsd: ratio?.limitUsd ?? null, remainingUsd, valueLabel, detail };
}

const isCreditWindow = (label: string): boolean => /extra usage/i.test(label) || /credit/i.test(label);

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
    const unlimited = budget !== null && budget <= 0;
    const computedUtilization = spend !== null && budget !== null && budget > 0 ? clampPercent((spend / budget) * 100) : null;
    const status: MonthlyBudgetModel["status"] = unlimited ? "unlimited" : policy.status === "warning" || policy.status === "hard_stop" || policy.status === "ok" ? policy.status : "unknown";
    return {
      source: "policy", spendCents: spend, budgetCents: budget, remainingCents: unlimited ? null : finiteNumber(policy.remainingAmount),
      utilizationPercent: unlimited ? null : finiteNumber(policy.utilizationPercent) ?? computedUtilization,
      warnPercent: finiteNumber(policy.warnPercent), status,
    };
  }
  const costs = isRecord(dashboardCosts) ? (isRecord(dashboardCosts.costs) ? dashboardCosts.costs : dashboardCosts) : null;
  const spend = costs ? finiteNumber(costs.monthSpendCents) : null;
  const budget = costs ? finiteNumber(costs.monthBudgetCents) : null;
  const utilization = costs ? finiteNumber(costs.monthUtilizationPercent) : null;
  if (spend === null && budget === null && utilization === null) {
    return { source: "none", spendCents: null, budgetCents: null, remainingCents: null, utilizationPercent: null, warnPercent: null, status: "unknown" };
  }
  const unlimited = budget !== null && budget <= 0;
  const computedUtilization = spend !== null && budget !== null && budget > 0 ? clampPercent((spend / budget) * 100) : null;
  return {
    source: "dashboard", spendCents: spend, budgetCents: budget,
    remainingCents: unlimited || spend === null || budget === null ? null : budget - spend,
    utilizationPercent: unlimited ? null : utilization ?? computedUtilization,
    warnPercent: null, status: unlimited ? "unlimited" : "unknown",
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
  type Group = { meteredCostCents: number; apiRunCount: number; subscriptionRunCount: number; totalTokens: number; hasBilledUsage: boolean; hasSubscriptionUsage: boolean };
  const groups = new Map<string, Group>();
  for (const row of Array.isArray(byProvider) ? byProvider : []) {
    if (!isRecord(row)) continue;
    const provider = textOrNull(row.provider) ?? "unknown";
    const current = groups.get(provider) ?? { meteredCostCents: 0, apiRunCount: 0, subscriptionRunCount: 0, totalTokens: 0, hasBilledUsage: false, hasSubscriptionUsage: false };
    const genericTokens = numberOrZero(row.inputTokens) + numberOrZero(row.cachedInputTokens) + numberOrZero(row.outputTokens);
    const subscriptionTokens = numberOrZero(row.subscriptionInputTokens) + numberOrZero(row.subscriptionCachedInputTokens) + numberOrZero(row.subscriptionOutputTokens);
    const rowCostCents = numberOrZero(row.costCents);
    const rowApiRunCount = numberOrZero(row.apiRunCount);
    const rowSubscriptionRunCount = numberOrZero(row.subscriptionRunCount);
    current.meteredCostCents += rowCostCents;
    current.apiRunCount += rowApiRunCount;
    current.subscriptionRunCount += rowSubscriptionRunCount;
    current.totalTokens += genericTokens > 0 ? genericTokens : subscriptionTokens;
    current.hasBilledUsage ||= rowApiRunCount > 0 || rowCostCents > 0 || row.billingType === "credits" || row.billingType === "subscription_overage" || row.billingType === "metered_api";
    current.hasSubscriptionUsage ||= rowSubscriptionRunCount > 0 || row.billingType === "subscription_included" || subscriptionTokens > 0;
    groups.set(provider, current);
  }
  const totalCost = Array.from(groups.values()).reduce((sum, row) => sum + row.meteredCostCents, 0);
  return Array.from(groups.entries()).map(([provider, row]) => {
    const hasBilledUsage = row.hasBilledUsage || row.meteredCostCents > 0;
    const mode: ProviderUsageAggregate["mode"] = hasBilledUsage && row.hasSubscriptionUsage ? "hybrid" : hasBilledUsage ? "api" : "subscription";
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

const isRateWindow = (value: unknown): value is UsageRateWindow => isRecord(value) && finiteNumber(value.usedPercent) !== null;

export function summarizeForSidebar(sub: SubscriptionQuotaModel | null | undefined, usage: BudgetAndUsageModel | null | undefined): SidebarUsageSummary {
  const peakCandidate = sub?.peakWindow;
  const peak = isRateWindow(peakCandidate) ? peakCandidate : null;
  const subscription = peak ? {
    usedPercent: peak.usedPercent, remainingPercent: clampPercent(100 - peak.usedPercent), provider: peak.provider, label: peak.label,
    severity: severityOf(peak.usedPercent) as "ok" | "warning" | "danger",
  } : null;
  const monthly = usage?.monthlyBudget ?? null;
  const providerRows = Array.isArray(usage?.providerUsage) ? usage.providerUsage : [];
  const providerSpendCents = providerRows.reduce((sum, row) => sum + numberOrZero(row?.meteredCostCents), 0);
  const monthlySpendCents = finiteNumber(monthly?.spendCents);
  const monthlyBudgetCents = finiteNumber(monthly?.budgetCents);
  const monthlyUtilization = finiteNumber(monthly?.utilizationPercent);
  const hasMonthlyMeasurements = monthlySpendCents !== null || monthlyBudgetCents !== null || monthlyUtilization !== null || finiteNumber(monthly?.remainingCents) !== null;
  const monthlySpendText = monthlySpendCents === null ? null : formatCents(monthlySpendCents);
  const monthlyBudgetText = monthlyBudgetCents === null ? null : formatCents(monthlyBudgetCents);
  const emptyBudgetOrSpend = {
    state: "empty" as const, usedPercent: null, remainingPercent: null, spendCents: null, budgetCents: null, valueText: null, severity: "unknown" as const,
  };
  const budgetOrSpend = monthly && monthly.source !== "none" ? hasMonthlyMeasurements ? {
    state: monthlyUtilization === null ? ("spend" as const) : ("budget" as const),
    usedPercent: monthlyUtilization,
    remainingPercent: monthlyUtilization === null ? null : clampPercent(100 - monthlyUtilization),
    spendCents: monthlySpendCents, budgetCents: monthlyBudgetCents,
    valueText: monthlyUtilization === null ? monthlySpendText : monthlySpendText && monthlyBudgetText ? `${monthlySpendText} / ${monthlyBudgetText}` : monthlySpendText,
    severity: severityOf(monthlyUtilization),
  } : emptyBudgetOrSpend : providerSpendCents > 0 ? {
    state: "spend" as const, usedPercent: null, remainingPercent: null, spendCents: providerSpendCents, budgetCents: null, valueText: formatCents(providerSpendCents), severity: "unknown" as const,
  } : null;
  const creditPools = Array.isArray(sub?.creditPools) ? sub.creditPools : [];
  const credit = creditPools.find((pool) => pool?.state !== "disabled") ?? creditPools[0] ?? null;
  const creditLabel = credit && typeof credit.valueLabel === "string" ? `${credit.provider} ${credit.label}: ${credit.valueLabel}` : null;
  const hasBudgetOrSpendData = budgetOrSpend !== null && budgetOrSpend.state !== "empty";
  return {
    hasAnyData: Boolean(subscription || hasBudgetOrSpendData || creditLabel || providerRows.length || usage?.financeLedger?.hasEvents),
    subscription, budgetOrSpend, creditNote: creditLabel,
  };
}
