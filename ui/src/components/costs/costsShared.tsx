import type { ReactNode } from "react";
import type {
  BudgetPolicySummary,
  CostByAgent,
  CostByBiller,
  CostByProject,
  CostByProviderModel,
  FinanceEvent,
} from "@paperwork/shared";
import type { CsvCellValue } from "../../lib/csvExport";
import { billingTypeDisplayName, cn, formatCents, formatTokens, providerDisplayName } from "../../lib/utils";

export const NO_COMPANY = "__none__";
export const COST_TABS = ["overview", "budgets", "providers", "billers", "finance"] as const;
export type CostsMainTab = (typeof COST_TABS)[number];
export const VALID_COST_TABS = new Set<string>(COST_TABS);

export function parseCostsTab(search: string): CostsMainTab {
  const raw = new URLSearchParams(search).get("tab")?.trim() ?? "";
  return VALID_COST_TABS.has(raw) ? (raw as CostsMainTab) : "overview";
}

export function centsToUsdString(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function currentWeekRange(): { from: string; to: string } {
  const now = new Date();
  const day = now.getDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon, 0, 0, 0, 0);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6, 23, 59, 59, 999);
  return { from: mon.toISOString(), to: sun.toISOString() };
}

export function sumCentsBy<T extends { costCents: number }>(rows: readonly T[] | undefined, keyOf: (row: T) => string): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows ?? []) {
    const key = keyOf(row);
    map.set(key, (map.get(key) ?? 0) + row.costCents);
  }
  return map;
}

export function groupRowsBy<T>(rows: readonly T[] | undefined, keyOf: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows ?? []) {
    const key = keyOf(row);
    const group = map.get(key);
    if (group) group.push(row);
    else map.set(key, [row]);
  }
  return map;
}

export type TokenCostRow = { inputTokens: number; cachedInputTokens: number; outputTokens: number; costCents: number };

export function UsageTabLabel({ name, rows }: { name: string; rows: readonly TokenCostRow[] }) {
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

export function buildUsageTabItems<T extends TokenCostRow>(allLabel: string, grouped: Map<string, T[]>): { value: string; label: ReactNode }[] {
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

export const TACTILE_CARD_CLASS = "tactile-card rounded-xl";

export function MiniBar({ percent, tone = "bg-primary" }: { percent: number; tone?: string }) {
  return (
    <span className="block h-1.5 w-16 overflow-hidden rounded-full border border-border bg-muted">
      <span className={cn("block h-full rounded-full transition-[width] duration-150", tone)} style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
    </span>
  );
}

export interface BuildActiveCsvExportInput {
  mainTab: CostsMainTab;
  spendData?: {
    byAgent: CostByAgent[];
    byProject: CostByProject[];
  };
  budgetPolicies: readonly BudgetPolicySummary[];
  providerData: readonly CostByProviderModel[] | undefined;
  effectiveProvider: string;
  billerData: readonly CostByBiller[] | undefined;
  effectiveBiller: string;
  financeEvents: readonly FinanceEvent[];
}

export function buildActiveCsvExport({
  mainTab,
  spendData,
  budgetPolicies,
  providerData,
  effectiveProvider,
  billerData,
  effectiveBiller,
  financeEvents,
}: BuildActiveCsvExportInput): { headers: string[]; rows: CsvCellValue[][] } {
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
    rows: financeEvents.map((e) => [e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt), providerDisplayName(e.biller), e.eventKind, e.direction, centsToUsdString(e.amountCents), e.currency, e.description ?? ""]),
  };
}
