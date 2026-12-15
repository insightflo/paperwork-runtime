/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CostByProviderModel, ProviderQuotaResult } from "@paperwork/shared";
import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { costsApi } from "../../../api/costs";
import { budgetsApi } from "../../../api/budgets";
import { ApiCreditUsagePanel, type ApiCreditUsagePanelProps } from "../ApiCreditUsagePanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children?: ReactNode; className?: string }) => <a href={to} className={className}>{children}</a>,
}));
vi.mock("../../../api/costs", () => ({ costsApi: { byProvider: vi.fn(), financeSummary: vi.fn(), financeByBiller: vi.fn(), quotaWindows: vi.fn() } }));
vi.mock("../../../api/budgets", () => ({ budgetsApi: { overview: vi.fn() } }));

const QUOTAS: ProviderQuotaResult[] = [
  { provider: "claude", source: "oauth", ok: true, windows: [
    { label: "Current week", usedPercent: 40, resetsAt: null, valueLabel: null }, { label: "Current session", usedPercent: 82, resetsAt: null, valueLabel: null }, { label: "Extra usage", usedPercent: 35, resetsAt: null, valueLabel: "$17.50 / $50.00" },
  ] },
  { provider: "codex", source: "oauth", ok: true, windows: [
    { label: "Weekly limit", usedPercent: 65, resetsAt: null, valueLabel: null }, { label: "Credits", usedPercent: null, resetsAt: null, valueLabel: "$4.20 remaining" },
  ] },
];
const PENDING_QUOTAS: ProviderQuotaResult[] = [{ provider: "claude", source: "oauth", ok: false, error: "quota refresh in progress", windows: [] }];
const DASHBOARD_COSTS = { monthSpendCents: 4200, monthBudgetCents: 10_000, monthUtilizationPercent: 42 };
const COMPANY_POLICY = { policyId: "company-policy", scopeType: "company", scopeId: "company-1", scopeName: "Company", metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10_000, observedAmount: 4200, remainingAmount: 5800, utilizationPercent: 42, warnPercent: 80, isActive: true, status: "ok" };
const ALERT_POLICY = { policyId: "agent-policy", scopeType: "agent", scopeId: "agent-1", scopeName: "Agent Alpha", metric: "billed_cents", windowKind: "calendar_month_utc", amount: 5000, observedAmount: 4550, remainingAmount: 450, utilizationPercent: 91, warnPercent: 80, isActive: true, status: "warning" };
const usageRow = (overrides: Partial<CostByProviderModel>): CostByProviderModel => ({
  provider: "anthropic", biller: "anthropic", billingType: "metered_api", model: "model", costCents: 0,
  inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, apiRunCount: 0, subscriptionRunCount: 0,
  subscriptionInputTokens: 0, subscriptionCachedInputTokens: 0, subscriptionOutputTokens: 0, ...overrides,
});
const BY_PROVIDER = [
  usageRow({ costCents: 300, inputTokens: 12, outputTokens: 8, apiRunCount: 2 }),
  usageRow({ billingType: "subscription_included", subscriptionInputTokens: 20, subscriptionOutputTokens: 10, subscriptionRunCount: 3 }),
  usageRow({ provider: "openai", biller: "openai", costCents: 100, inputTokens: 6, outputTokens: 4, apiRunCount: 1 }),
  usageRow({ provider: "google", biller: "google", billingType: "subscription_included", subscriptionInputTokens: 7, subscriptionOutputTokens: 3, subscriptionRunCount: 2 }),
];
const FINANCE_SUMMARY = { companyId: "company-1", debitCents: 700, creditCents: 300, netCents: 400, estimatedDebitCents: 100, eventCount: 3 };
const EMPTY_BUDGET = { companyId: "company-1", policies: [], activeIncidents: [], pausedAgentCount: 0, pausedProjectCount: 0, pendingApprovalCount: 0 };
const BUDGET_OVERVIEW = { ...EMPTY_BUDGET, policies: [COMPANY_POLICY, ALERT_POLICY] };

function mockDefaultApis() {
  (costsApi.byProvider as Mock).mockResolvedValue(BY_PROVIDER);
  (costsApi.financeSummary as Mock).mockResolvedValue(FINANCE_SUMMARY);
  (costsApi.financeByBiller as Mock).mockResolvedValue([{ biller: "anthropic", debitCents: 700, creditCents: 300, netCents: 400, estimatedDebitCents: 100, eventCount: 3, kindCount: 2 }]);
  (costsApi.quotaWindows as Mock).mockResolvedValue([]);
  (budgetsApi.overview as Mock).mockResolvedValue(BUDGET_OVERVIEW);
}

let container: HTMLDivElement;
let root: Root | null;
let queryClient: QueryClient;

async function flushMicrotasks() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}
async function waitFor(assertion: () => void, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    }
  }
}
async function renderPanel(overrides: Partial<ApiCreditUsagePanelProps> = {}) {
  await act(async () => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <ApiCreditUsagePanel companyId="company-1" dashboardCosts={DASHBOARD_COSTS} quotas={QUOTAS} {...overrides} />
      </QueryClientProvider>,
    );
  });
  await flushMicrotasks();
}
function alertTexts() {
  return Array.from(container.querySelectorAll('[role="alert"]')).map((el) => el.textContent).join(" ");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDefaultApis();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  container.remove();
  vi.useRealTimers();
});

describe("ApiCreditUsagePanel", () => {
  it("renders SVG gauges, credit pools, factual ledger, provider mode bars, and alert policy chips", async () => {
    await renderPanel();
    await waitFor(() => {
      expect(container.textContent).toContain("재무 원장 (당월)");
      expect(container.textContent).toContain("Anthropic");
      expect(container.textContent).toContain("에이전트 Agent Alpha · 경고 91%");
    });
    expect(container.querySelector('[data-testid="api-credit-usage-panel"]')).toBeTruthy();
    expect(container.querySelector('svg[role="meter"][aria-label*="구독 한도 피크"]')?.getAttribute("aria-valuenow")).toBe("82");
    expect(container.querySelector('svg[role="meter"][aria-label*="월간 예산 한도"]')?.getAttribute("aria-valuenow")).toBe("42");
    expect(container.textContent).toContain("Claude Extra usage");
    expect(container.textContent).toContain("Codex Credits");
    const codexCredit = Array.from(container.querySelectorAll("div.rounded-md.border")).find((el) => el.textContent?.includes("Codex Credits"));
    expect(codexCredit?.textContent).toContain("$4.20 남음");
    expect(codexCredit?.textContent).not.toContain("%");
    expect(codexCredit?.querySelector('[role="meter"]')).toBeNull();
    expect(container.textContent).toContain("재무 원장 (당월)");
    expect(container.textContent).toContain("$7.00");
    expect(container.textContent).toContain("$42.00 / $100.00");
    expect(container.textContent).toContain("Anthropic");
    expect(container.textContent).toContain("혼합");
    expect(container.textContent).toContain("OpenAI");
    expect(container.textContent).toContain("Google");
    expect(container.querySelectorAll('svg[role="img"][aria-label*="당월 비용 비중"]')).toHaveLength(3);
    expect(container.querySelector('svg[role="img"][aria-label="Anthropic 당월 비용 비중 75%"]')).toBeTruthy();
    expect(container.textContent).toContain("에이전트 Agent Alpha · 경고 91%");
    expect(costsApi.byProvider).toHaveBeenCalledWith("company-1", expect.stringMatching(/^\d{4}-\d{2}-01T00:00:00\.000Z$/), expect.stringMatching(/T23:59:59\.999Z$/));
  });

  it("renders a neutral 100 percent share bar for a single provider", async () => {
    (costsApi.byProvider as Mock).mockResolvedValue([usageRow({ costCents: 500, inputTokens: 10, outputTokens: 5, apiRunCount: 1 })]);
    await renderPanel();
    await waitFor(() => expect(container.querySelector('svg[aria-label="Anthropic 당월 비용 비중 100%"]')).toBeTruthy());
    const item = container.querySelector("li");
    const bar = item?.querySelector('svg[role="img"][aria-label="Anthropic 당월 비용 비중 100%"]');
    expect(item?.querySelector('[data-provider="anthropic"]')).toBeTruthy();
    expect(item?.querySelector('[role="meter"]')).toBeNull();
    expect(item?.textContent).not.toContain("남음");
    const fills = Array.from(bar?.querySelectorAll("rect") ?? []).map((rect) => rect.style.fill);
    expect(fills).toContain("var(--pw-token-provider-current)");
    expect(fills.some((fill) => fill.includes("--pw-token-danger") || fill.includes("--pw-token-warning"))).toBe(false);
  });

  it("uses token-share labels when no provider has metered cost", async () => {
    (costsApi.byProvider as Mock).mockResolvedValue([
      usageRow({ billingType: "subscription_included", subscriptionInputTokens: 20, subscriptionOutputTokens: 10, subscriptionRunCount: 3 }),
      usageRow({ provider: "google", biller: "google", billingType: "subscription_included", subscriptionInputTokens: 7, subscriptionOutputTokens: 3, subscriptionRunCount: 2 }),
    ]);
    await renderPanel();
    await waitFor(() => expect(container.querySelector('svg[aria-label="Anthropic 당월 토큰 비중 75%"]')).toBeTruthy());
    expect(container.querySelector('svg[aria-label="Google 당월 토큰 비중 25%"]')).toBeTruthy();
    expect(container.textContent).toContain("당월 토큰 비중 75.0%");
    expect(container.querySelector('svg[aria-label*="당월 비용 비중"]')).toBeNull();
  });

  it("shows alerts instead of empty or silent states when provider, budget, or finance queries fail", async () => {
    (costsApi.byProvider as Mock).mockRejectedValue(new Error("provider usage unavailable"));
    (costsApi.financeSummary as Mock).mockRejectedValue(new Error("finance unavailable"));
    (budgetsApi.overview as Mock).mockRejectedValue(new Error("budgets unavailable"));
    await renderPanel();
    await waitFor(() => expect(alertTexts()).toContain("당월 공급자별 사용량을 불러오지 못했습니다."));
    expect(alertTexts()).toContain("예산 정책 조회에 실패해 요약 값만 표시합니다.");
    expect(alertTexts()).toContain("당월 재무 원장을 불러오지 못했습니다.");
    expect(container.textContent).not.toContain("당월 공급자별 사용량 데이터가 없습니다.");
  });

  it("renders a disabled Claude Extra usage state without a meter", async () => {
    const disabled: ProviderQuotaResult[] = [{ provider: "claude", source: "oauth", ok: true, windows: [
      { label: "Extra usage", usedPercent: null, resetsAt: null, valueLabel: "Not enabled" },
    ] }];
    await renderPanel({ quotas: disabled });
    const extra = Array.from(container.querySelectorAll("div.rounded-md.border")).find((el) => el.textContent?.includes("Claude Extra usage"));
    expect(extra?.textContent).toContain("비활성");
    expect(extra?.textContent).toContain("Not enabled");
    expect(extra?.querySelector('[role="meter"]')).toBeNull();
  });

  it("shows unlimited budget honestly and links empty states to budget and provider tabs", async () => {
    (costsApi.byProvider as Mock).mockResolvedValue([]);
    (costsApi.financeSummary as Mock).mockResolvedValue({ ...FINANCE_SUMMARY, debitCents: 0, creditCents: 0, netCents: 0, eventCount: 0 });
    (budgetsApi.overview as Mock).mockResolvedValue(EMPTY_BUDGET);
    await renderPanel({ dashboardCosts: { monthSpendCents: 500, monthBudgetCents: 0, monthUtilizationPercent: 0 }, quotas: [] });
    expect(container.textContent).toContain("무제한 · 당월 $5.00");
    expect(container.textContent).not.toContain("$5.00 / $0.00");
    expect(container.textContent).toContain("당월 공급자별 사용량 데이터가 없습니다.");
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>("a[href]"));
    expect(links.some((link) => link.getAttribute("href") === "/costs?tab=budgets")).toBe(true);
    const providerCta = links.find((link) => link.textContent === "프로바이더 연결·확인");
    expect(providerCta?.getAttribute("href")).toBe("/costs?tab=providers");
  });

  it("shows probe errors and manual refresh reports failure then applies success", async () => {
    await renderPanel({ quotas: [{ provider: "codex", source: "oauth", ok: false, error: "auth failed", windows: [] }] });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Codex 조회 오류");
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="쿼터 새로고침"]');
    expect(button?.type).toBe("button");
    expect(button?.getAttribute("aria-busy")).toBe("false");
    (costsApi.quotaWindows as Mock).mockRejectedValueOnce(new Error("offline"));
    await act(async () => { button?.click(); });
    await flushMicrotasks();
    expect(costsApi.quotaWindows).toHaveBeenCalledWith("company-1", { refresh: true });
    expect(alertTexts()).toContain("쿼터를 새로고침하지 못했습니다.");
    const fresh: ProviderQuotaResult[] = [{ provider: "claude", source: "oauth", ok: true, windows: [
      { label: "Current session", usedPercent: 91, resetsAt: null, valueLabel: null },
    ] }];
    (costsApi.quotaWindows as Mock).mockResolvedValueOnce(fresh);
    await act(async () => { button?.click(); });
    await waitFor(() => expect(container.textContent).toContain("Claude · Current session"));
    expect(alertTexts()).not.toContain("쿼터를 새로고침하지 못했습니다.");
  });

  it("bounds pending quota auto-retry to three polls", async () => {
    vi.useFakeTimers();
    (costsApi.quotaWindows as Mock).mockResolvedValue(PENDING_QUOTAS);
    await renderPanel({ quotas: PENDING_QUOTAS });
    expect(costsApi.quotaWindows).not.toHaveBeenCalled();
    expect(container.textContent).toContain("잠시 후 자동 확인");
    for (let index = 0; index < 3; index += 1) {
      await act(async () => {
        vi.advanceTimersByTime(2500);
        await Promise.resolve();
      });
    }
    await flushMicrotasks();
    expect(container.textContent).toContain("자동 확인 한도 도달 · 새로고침으로 재시도");
    expect(costsApi.quotaWindows).toHaveBeenCalledTimes(3);
    expect(costsApi.quotaWindows).toHaveBeenNthCalledWith(1, "company-1");
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(costsApi.quotaWindows).toHaveBeenCalledTimes(3);
  });

  it("clears stale refresh state and resets pending polling when the company changes", async () => {
    vi.useFakeTimers();
    (costsApi.quotaWindows as Mock).mockResolvedValue(PENDING_QUOTAS);
    await renderPanel({ quotas: PENDING_QUOTAS });
    await act(async () => { vi.advanceTimersByTime(2500); await Promise.resolve(); });
    expect(costsApi.quotaWindows).toHaveBeenCalledTimes(1);
    (costsApi.quotaWindows as Mock).mockRejectedValueOnce(new Error("offline"));
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="쿼터 새로고침"]')?.click(); });
    await flushMicrotasks();
    expect(costsApi.quotaWindows).toHaveBeenCalledTimes(2);
    expect(alertTexts()).toContain("쿼터를 새로고침하지 못했습니다.");

    await renderPanel({ quotas: PENDING_QUOTAS, companyId: "company-2" });
    expect(alertTexts()).not.toContain("쿼터를 새로고침하지 못했습니다.");
    expect(container.textContent).toContain("구독 한도 데이터 없음");
    await renderPanel({ quotas: PENDING_QUOTAS.map((quota) => ({ ...quota })), companyId: "company-2" });
    for (let index = 0; index < 3; index += 1) await act(async () => { vi.advanceTimersByTime(2500); await Promise.resolve(); });
    expect(costsApi.quotaWindows).toHaveBeenCalledTimes(5);
    expect(costsApi.quotaWindows).toHaveBeenNthCalledWith(3, "company-2");
    expect(costsApi.quotaWindows).toHaveBeenNthCalledWith(5, "company-2");
    await act(async () => { vi.advanceTimersByTime(10_000); await Promise.resolve(); });
    expect(costsApi.quotaWindows).toHaveBeenCalledTimes(5);
  });
});

describe("Stage 2 static source audit", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const readSrc = (rel: string) => readFileSync(path.resolve(here, rel), "utf8");
  const lineCount = (src: string) => src.split("\n").length - (src.endsWith("\n") ? 1 : 0);

  it("keeps panel and touched dashboard files inside line, token, and styling baselines", () => {
    const tokensCss = readSrc("../../../styles/paperwork-tokens.css");
    const declared = new Set(Array.from(tokensCss.matchAll(/(--pw-token-[a-z0-9-]+)\s*:/g), (match) => match[1]));
    const panel = readSrc("../ApiCreditUsagePanel.tsx");
    expect(lineCount(panel)).toBeLessThan(295);
    expect(panel.match(/#[0-9a-fA-F]{3,8}\b/)).toBeNull();
    expect(panel.match(new RegExp(`\\b${"slate"}-`))).toBeNull();
    expect(panel.match(/\btext-\[\d+(?:\.\d+)?px\]/)).toBeNull();
    for (const ref of panel.matchAll(/var\((--pw-token-[a-z0-9-]+)\)/g)) expect(declared.has(ref[1]!), `undeclared token ${ref[1]}`).toBe(true);
    const dashboard = readSrc("../../../pages/Dashboard.tsx");
    const health = readSrc("../HealthAndQuotaPanel.tsx");
    expect(lineCount(dashboard)).toBeLessThanOrEqual(362);
    expect(lineCount(health)).toBeLessThan(292);
    expect(dashboard.match(/\btext-\[\d+(?:\.\d+)?px\]/g)).toHaveLength(4);
    expect(health.match(/\btext-\[\d+(?:\.\d+)?px\]/g)).toHaveLength(13);
  });
});
