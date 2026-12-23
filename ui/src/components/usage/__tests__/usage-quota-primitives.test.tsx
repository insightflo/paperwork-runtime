import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  getCurrentUtcMonthRange,
  isQuotaRefreshPendingError,
  normalizeBudgetAndUsage,
  normalizeSubscriptionQuotas,
  parseDollarRatio,
  parseRemainingDollar,
  summarizeForSidebar,
} from "../../../lib/usage-quota-model";
import {
  SidebarDualRingSvg,
  UsageArcGaugeSvg,
  UsageSegmentedBarSvg,
  usageSeverityStrokeVar,
  usageSeverityTextClass,
} from "../UsageLimitSvgPrimitives";

const quotaWindow = (label: string, usedPercent: number | null, valueLabel: string | null = null) => ({ label, usedPercent, resetsAt: null, valueLabel });
const quotaResult = (provider: string, windows: unknown[], ok = true, error?: string) => ({ provider, source: "test", ok, error, windows });

describe("usage-quota-model parsing and subscription normalization", () => {
  it("returns deterministic UTC calendar month bounds", () => {
    expect(getCurrentUtcMonthRange(new Date("2026-12-15T12:34:56Z"))).toEqual({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-31T23:59:59.999Z" });
    expect(getCurrentUtcMonthRange(new Date("2024-02-15T00:00:00Z")).to).toBe("2024-02-29T23:59:59.999Z");
  });

  it("parses dollar ratios and remaining-dollar labels without inventing percentages", () => {
    expect(parseDollarRatio("$12.50 / $50.00")).toEqual({ usedUsd: 12.5, limitUsd: 50, usedPercent: 25 });
    expect(parseDollarRatio("$150 / $100")?.usedPercent).toBe(100);
    expect(parseDollarRatio("$1 / $0")).toBeNull();
    expect(parseDollarRatio("not a ratio")).toBeNull();
    expect(parseDollarRatio("-$5 / $10")).toBeNull();
    expect(parseDollarRatio("$4,2 / $10")).toBeNull();
    expect(parseRemainingDollar("$4.20 remaining")).toBe(4.2);
    expect(parseRemainingDollar("$1,234.50 remaining")).toBe(1234.5);
    expect(parseRemainingDollar("-$4.20 remaining")).toBeNull();
    expect(parseRemainingDollar("$4,2 remaining")).toBeNull();
    expect(parseRemainingDollar("$4.20 left")).toBeNull();
    expect(isQuotaRefreshPendingError("Quota refresh in progress, retry soon")).toBe(true);
    expect(isQuotaRefreshPendingError("other error")).toBe(false);
  });

  it("normalizes rate windows, all Extra usage states, and Codex balance-only credits", () => {
    const model = normalizeSubscriptionQuotas([
      quotaResult("claude", [
        quotaWindow("Current week", 40),
        quotaWindow("Current session", 82),
        quotaWindow("Extra usage", 35),
      ]),
      quotaResult("claude", [quotaWindow("Extra usage", null, "$12.50 / $50.00")]),
      quotaResult("claude", [quotaWindow("Extra usage", null, "Not enabled")]),
      quotaResult("codex", [quotaWindow("Credits", null, "$4.20 remaining"), quotaWindow("Weekly limit", 65)]),
    ]);

    expect(model.rateWindows.map((row) => row.usedPercent)).toEqual([82, 65, 40]);
    expect(model.peakPercent).toBe(82);
    expect(model.peakWindow?.label).toBe("Current session");
    expect(model.creditPools).toHaveLength(4);
    expect(model.creditPools[0]).toMatchObject({ kind: "extra_usage", state: "enabled", usedPercent: 35 });
    expect(model.creditPools[1]).toMatchObject({ kind: "extra_usage", state: "enabled", usedPercent: 25, usedUsd: 12.5, limitUsd: 50 });
    expect(model.creditPools[2]).toMatchObject({ kind: "extra_usage", state: "disabled", usedPercent: null });
    expect(model.creditPools[3]).toMatchObject({ kind: "credits_balance", state: "balance_only", usedPercent: null, remainingUsd: 4.2 });
  });

  it("never derives a percent from ratio-shaped Codex Credits balance labels", () => {
    const model = normalizeSubscriptionQuotas([quotaResult("codex", [quotaWindow("Credits", null, "$5 / $10"), quotaWindow("Credits", 40)])]);
    expect(model.rateWindows).toEqual([]);
    expect(model.creditPools).toHaveLength(2);
    for (const pool of model.creditPools) expect(pool).toMatchObject({ kind: "credits_balance", usedPercent: null, usedUsd: null, limitUsd: null, remainingUsd: null });
  });

  it("classifies pending and error probes and is defensive against malformed input", () => {
    const model = normalizeSubscriptionQuotas([
      quotaResult("claude", [], false, "quota refresh in progress"),
      quotaResult("codex", [], false, "auth failed"),
      null,
      "bad",
    ]);
    expect(model.probeIssues.map((row) => row.kind)).toEqual(["pending", "error"]);
    expect(model.probeErrors.map((row) => row.kind)).toEqual(["error"]);
    expect(model.hasPendingRefresh).toBe(true);
    for (const input of [undefined, null, [], "bad", { windows: "bad" }]) {
      const empty = normalizeSubscriptionQuotas(input);
      expect(empty.rateWindows).toEqual([]);
      expect(empty.creditPools).toEqual([]);
      expect(empty.peakPercent).toBeNull();
    }
  });
});

describe("normalizeBudgetAndUsage", () => {
  const policy = (overrides: Record<string, unknown>) => ({
    policyId: "p-1", scopeType: "company", scopeId: "c", scopeName: "Company", metric: "billed_cents", windowKind: "calendar_month_utc",
    amount: 10_000, observedAmount: 4_000, remainingAmount: 6_000, utilizationPercent: 40, warnPercent: 75, isActive: true, status: "ok", ...overrides,
  });

  it("selects only the active company calendar-month billed-cents policy", () => {
    const model = normalizeBudgetAndUsage({
      dashboardCosts: { monthSpendCents: 999, monthBudgetCents: 1000, monthUtilizationPercent: 99.9 },
      budgetsOverview: { policies: [
        policy({ policyId: "inactive", isActive: false, observedAmount: 1 }),
        policy({ policyId: "wrong-scope", scopeType: "agent", observedAmount: 2 }),
        policy({ policyId: "wrong-window", windowKind: "rolling_30d", observedAmount: 3 }),
        policy({ policyId: "wrong-metric", metric: "run_count", observedAmount: 4 }),
        policy({ policyId: "right", observedAmount: 4_000 }),
      ] },
    });
    expect(model.monthlyBudget).toMatchObject({ source: "policy", spendCents: 4_000, budgetCents: 10_000, remainingCents: 6_000, utilizationPercent: 40 });
  });

  it("falls back to dashboard monthly spend only when no strict policy matches", () => {
    const model = normalizeBudgetAndUsage({ dashboardCosts: { monthSpendCents: 4200, monthBudgetCents: 10_000, monthUtilizationPercent: 42 }, budgetsOverview: [] });
    expect(model.monthlyBudget).toMatchObject({ source: "dashboard", spendCents: 4200, budgetCents: 10_000, utilizationPercent: 42 });
    const empty = normalizeBudgetAndUsage({ dashboardCosts: [], budgetsOverview: undefined });
    expect(empty.monthlyBudget.source).toBe("none");
  });

  it("sorts non-company warning policies and groups provider usage by mode and share", () => {
    const model = normalizeBudgetAndUsage({
      budgetsOverview: { policies: [
        { policyId: "a1", scopeType: "agent", scopeId: "a", scopeName: "Agent", utilizationPercent: 91, status: "hard_stop" },
        { policyId: "p1", scopeType: "project", scopeId: "p", scopeName: "Project", utilizationPercent: 80, status: "warning" },
        { policyId: "ok", scopeType: "agent", scopeId: "ok", scopeName: "Ok", utilizationPercent: 99, status: "ok" },
      ] },
      byProvider: [
        { provider: "anthropic", billingType: "metered_api", costCents: 300, inputTokens: 10, cachedInputTokens: 2, outputTokens: 8, apiRunCount: 2, subscriptionRunCount: 0 },
        { provider: "anthropic", billingType: "subscription_included", costCents: 0, inputTokens: 20, cachedInputTokens: 0, outputTokens: 10, apiRunCount: 0, subscriptionRunCount: 3 },
        { provider: "openai", billingType: "metered_api", costCents: 100, inputTokens: 5, cachedInputTokens: 0, outputTokens: 5, apiRunCount: 1, subscriptionRunCount: 0 },
      ],
    });
    expect(model.alertPolicies.map((row) => row.policyId)).toEqual(["a1", "p1"]);
    expect(model.providerUsage[0]).toMatchObject({ provider: "anthropic", meteredCostCents: 300, apiRunCount: 2, subscriptionRunCount: 3, totalTokens: 50, mode: "hybrid", sharePercent: 75 });
    expect(model.providerUsage[1]).toMatchObject({ provider: "openai", mode: "api", sharePercent: 25 });
  });

  it("classifies credits billing plus run-less subscription usage as hybrid", () => {
    const model = normalizeBudgetAndUsage({ byProvider: [
      { provider: "openai", billingType: "credits", costCents: 0, apiRunCount: 0, subscriptionRunCount: 0 },
      { provider: "openai", billingType: "subscription_included", costCents: 0, apiRunCount: 0, subscriptionRunCount: 0 },
    ] });
    expect(model.providerUsage[0]).toMatchObject({ provider: "openai", mode: "hybrid", subscriptionRunCount: 0 });
  });

  it("keeps finance ledger factual without burn percent or monthly-budget double counting", () => {
    const model = normalizeBudgetAndUsage({
      dashboardCosts: { monthSpendCents: 1000, monthBudgetCents: 2000, monthUtilizationPercent: 50 },
      financeSummary: { debitCents: 700, creditCents: 300, netCents: 400, estimatedDebitCents: 100, eventCount: 3 },
      financeByBiller: [{ biller: "anthropic", debitCents: 700, creditCents: 300, netCents: 400, estimatedDebitCents: 100, eventCount: 3 }],
    });
    expect(model.monthlyBudget.spendCents).toBe(1000);
    expect(model.financeLedger).toMatchObject({ hasEvents: true, debitCents: 700, creditCents: 300, netCents: 400, estimatedDebitCents: 100, eventCount: 3 });
    expect(model.financeLedger.topBillers[0]?.biller).toBe("anthropic");
    expect(model.financeLedger).not.toHaveProperty("burnPercent");
    const empty = normalizeBudgetAndUsage({ financeSummary: { eventCount: Number.NaN }, financeByBiller: [], byProvider: undefined });
    expect(empty.financeLedger.hasEvents).toBe(false);
    expect(empty.providerUsage).toEqual([]);
  });

  it("keeps unlimited monthly budgets amount-only with no remaining or utilization percent", () => {
    const usage = normalizeBudgetAndUsage({ dashboardCosts: { monthSpendCents: 500, monthBudgetCents: 0, monthUtilizationPercent: 0 }, budgetsOverview: [] });
    expect(usage.monthlyBudget).toMatchObject({ budgetCents: 0, remainingCents: null, utilizationPercent: null, status: "unlimited" });
    const unlimitedPolicy = normalizeBudgetAndUsage({ budgetsOverview: { policies: [policy({ amount: 0, observedAmount: 500, remainingAmount: null, utilizationPercent: null })] } });
    expect(unlimitedPolicy.monthlyBudget).toMatchObject({ remainingCents: null, utilizationPercent: null, status: "unlimited" });
    expect(summarizeForSidebar(null, usage).budgetOrSpend).toMatchObject({ usedPercent: null, remainingPercent: null, spendCents: 500, budgetCents: 0, valueText: "$5.00" });
  });

  it("keeps summarizeForSidebar defensive against malformed arrays and undefined input", () => {
    expect(() => summarizeForSidebar([] as never, [] as never)).not.toThrow();
    expect(summarizeForSidebar([] as never, [] as never).hasAnyData).toBe(false);
    expect(summarizeForSidebar(undefined, undefined).hasAnyData).toBe(false);
    expect(summarizeForSidebar({} as never, { monthlyBudget: {} } as never)).toMatchObject({ hasAnyData: false, budgetOrSpend: { state: "empty", usedPercent: null, remainingPercent: null } });
    expect(() => summarizeForSidebar({ creditPools: [null] } as never, { providerUsage: [null] } as never)).not.toThrow();
  });

  it("summarizes sidebar headlines without deriving a percent from balance-only credit", () => {
    const sub = normalizeSubscriptionQuotas([quotaResult("codex", [quotaWindow("Weekly limit", 80), quotaWindow("Credits", null, "$4.20 remaining")])]);
    const usage = normalizeBudgetAndUsage({ dashboardCosts: { monthSpendCents: 500, monthBudgetCents: 1000, monthUtilizationPercent: 50 } });
    const summary = summarizeForSidebar(sub, usage);
    expect(summary.hasAnyData).toBe(true);
    expect(summary.subscription).toMatchObject({ usedPercent: 80, remainingPercent: 20, severity: "warning" });
    expect(summary.budgetOrSpend).toMatchObject({ usedPercent: 50, remainingPercent: 50 });
    expect(summary.creditNote).toContain("$4.20 remaining");
    expect(summary.creditNote).not.toContain("%");
    const spendOnly = summarizeForSidebar(null, normalizeBudgetAndUsage({ byProvider: [{ provider: "anthropic", costCents: 250, apiRunCount: 1 }] }));
    expect(spendOnly.budgetOrSpend).toMatchObject({ spendCents: 250, budgetCents: null, usedPercent: null, severity: "unknown" });
  });
});

describe("UsageLimitSvgPrimitives", () => {
  it("maps severity to token strokes and text classes", () => {
    expect(usageSeverityStrokeVar(20)).toBe("var(--pw-token-success)");
    expect(usageSeverityStrokeVar(80)).toBe("var(--pw-token-warning)");
    expect(usageSeverityStrokeVar(95)).toBe("var(--pw-token-danger)");
    expect(usageSeverityTextClass(80)).toContain("--pw-token-warning-text");
  });

  it("renders UsageArcGaugeSvg as a used-percent meter with explicit captions", () => {
    const html = renderToStaticMarkup(<UsageArcGaugeSvg usedPercent={82} label="구독 한도" warnAt={75} />);
    expect(html).toContain('role="meter"');
    expect(html).toContain('aria-valuenow="82"');
    expect(html).toContain("구독 한도 사용 82% · 남음 18%");
    expect(html).toContain('stroke-dasharray="82 100"');
    expect(html).toContain("사용 82%");
    expect(html).toContain("남음 18% · 주의");
    expect(html).toContain("tabular-nums");
    expect(html).toContain("<line");
  });

  it("rounds UsageArcGaugeSvg once so used and remaining captions sum to 100", () => {
    const html = renderToStaticMarkup(<UsageArcGaugeSvg usedPercent={12.5} label="구독 한도" />);
    expect(html).toContain('aria-valuenow="13"');
    expect(html).toContain('stroke-dasharray="13 100"');
    expect(html).toContain("사용 13%");
    expect(html).toContain("남음 87%");
    expect(html).not.toContain("남음 88%");
    expect(renderToStaticMarkup(<UsageSegmentedBarSvg usedPercent={12.5} label="월간 예산" />)).toContain('aria-valuenow="13"');
    const ring = renderToStaticMarkup(<SidebarDualRingSvg subscriptionUsedPercent={12.5} budgetUsedPercent={12.5} />);
    expect(ring).toContain('stroke-dasharray="87 100"');
    expect(ring).not.toContain('stroke-dasharray="88 100"');
  });

  it("uses img ARIA instead of an invalid meter when usage data is absent", () => {
    const arc = renderToStaticMarkup(<UsageArcGaugeSvg usedPercent={null} label="구독 한도" />);
    const bar = renderToStaticMarkup(<UsageSegmentedBarSvg usedPercent={null} label="월간 예산" />);
    for (const html of [arc, bar]) {
      expect(html).not.toContain('role="meter"');
      expect(html).toContain('role="img"');
      expect(html).not.toContain("aria-valuenow");
      expect(html).toContain("데이터 없음");
    }
  });

  it("renders UsageSegmentedBarSvg with 20 segments, used-percent fills, and meter ARIA", () => {
    const html = renderToStaticMarkup(<UsageSegmentedBarSvg usedPercent={50} label="월간 예산" warnAt={75} />);
    expect(html).toContain('viewBox="0 0 120 10"');
    expect(html.match(/<rect/g)).toHaveLength(20);
    expect(html.match(/data-filled="true"/g)).toHaveLength(10);
    expect(html).toContain('rx="1.5"');
    expect(html).toContain('role="meter"');
    expect(html).toContain("월간 예산 사용 50% · 남음 50%");
    expect(html).toContain("<line");
  });

  it("supports embedded segmented bars and renders SidebarDualRingSvg as remaining-percent rings", () => {
    const embedded = renderToStaticMarkup(<UsageSegmentedBarSvg usedPercent={50} embedded />);
    expect(embedded).toContain('aria-hidden="true"');
    expect(embedded).not.toContain('role="meter"');

    const ring = renderToStaticMarkup(<SidebarDualRingSvg subscriptionUsedPercent={80} budgetUsedPercent={40} centerMark="한도" />);
    expect(ring).toContain('stroke-dasharray="20 100"');
    expect(ring).toContain('stroke-dasharray="60 100"');
    expect(ring).toContain('data-ring="subscription"');
    expect(ring).toContain('data-ring="budget"');
    expect(ring).toContain("-rotate-90");
    expect(ring).toContain('font-size="8.5"');
    expect(ring).toContain("구독 사용 80% · 남음 20%");
    expect(ring).toContain("월간 예산 사용 40% · 남음 60%");

    const usedFill = renderToStaticMarkup(<UsageArcGaugeSvg usedPercent={80} />);
    expect(usedFill).toContain('stroke-dasharray="80 100"');
    expect(ring).not.toContain('stroke-dasharray="80 100"');
  });
});

describe("static design-token and size audit", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const readSrc = (rel: string) => readFileSync(path.resolve(here, rel), "utf8");

  it("keeps new production files small and free of forbidden styling", () => {
    const tokensCss = readSrc("../../../styles/paperwork-tokens.css");
    const declared = new Set(Array.from(tokensCss.matchAll(/(--pw-token-[a-z0-9-]+)\s*:/g), (match) => match[1]));
    const files = ["../../../lib/usage-quota-model.ts", "../UsageLimitSvgPrimitives.tsx"];
    for (const rel of files) {
      const src = readSrc(rel);
      expect(src.split("\n").length - (src.endsWith("\n") ? 1 : 0), `${rel} must stay under 1000 lines`).toBeLessThan(1000);
      expect(src.match(/#[0-9a-fA-F]{3,8}\b/), `${rel} raw hex`).toBeNull();
      expect(src.match(new RegExp(`\\b${"slate"}-`)), `${rel} slate class`).toBeNull();
      expect(src.match(/\btext-\[\d+(?:\.\d+)?px\]/), `${rel} arbitrary text size`).toBeNull();
      for (const ref of src.matchAll(/var\((--pw-token-[a-z0-9-]+)\)/g)) {
        expect(declared.has(ref[1]!), `${rel} undeclared token ${ref[1]}`).toBe(true);
      }
    }
    expect(readSrc("../../../api/costs.ts")).toContain("?refresh=1");
  });
});
