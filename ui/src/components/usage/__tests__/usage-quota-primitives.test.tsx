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
    expect(getCurrentUtcMonthRange(new Date("2026-12-15T12:34:56Z"))).toEqual({
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T23:59:59.999Z",
    });
    expect(getCurrentUtcMonthRange(new Date("2024-02-15T00:00:00Z")).to).toBe("2024-02-29T23:59:59.999Z");
  });

  it("parses dollar ratios and remaining-dollar labels without inventing percentages", () => {
    expect(parseDollarRatio("$12.50 / $50.00")).toEqual({ usedUsd: 12.5, limitUsd: 50, usedPercent: 25 });
    expect(parseDollarRatio("$150 / $100")?.usedPercent).toBe(100);
    expect(parseDollarRatio("$1 / $0")).toBeNull();
    expect(parseDollarRatio("not a ratio")).toBeNull();
    expect(parseRemainingDollar("$4.20 remaining")).toBe(4.2);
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
    expect(model.creditPools[0]).toMatchObject({ state: "enabled", usedPercent: 35 });
    expect(model.creditPools[1]).toMatchObject({ state: "enabled", usedPercent: 25, usedUsd: 12.5, limitUsd: 50 });
    expect(model.creditPools[2]).toMatchObject({ state: "disabled", usedPercent: null });
    expect(model.creditPools[3]).toMatchObject({ state: "balance_only", usedPercent: null, remainingUsd: 4.2 });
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
        { provider: "openai", billingType: "subscription_included", costCents: 100, inputTokens: 5, cachedInputTokens: 0, outputTokens: 5, apiRunCount: 0, subscriptionRunCount: 1 },
      ],
    });
    expect(model.alertPolicies.map((row) => row.policyId)).toEqual(["a1", "p1"]);
    expect(model.providerUsage[0]).toMatchObject({ provider: "anthropic", meteredCostCents: 300, apiRunCount: 2, subscriptionRunCount: 3, totalTokens: 50, mode: "hybrid", sharePercent: 75 });
    expect(model.providerUsage[1]).toMatchObject({ provider: "openai", mode: "subscription", sharePercent: 25 });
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
      expect(src.split("\n").length - (src.endsWith("\n") ? 1 : 0), `${rel} must stay under 300 lines`).toBeLessThan(300);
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
