// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarUsageQuotaCard } from "../SidebarUsageQuotaCard";

const harness = vi.hoisted(() => ({
  quota: undefined as unknown,
  dashboard: undefined as unknown,
  budgets: undefined as unknown,
  provider: undefined as unknown,
  returnUndefined: false,
  refetch: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options?: { queryKey?: readonly unknown[] }) => {
    if (harness.returnUndefined) return undefined;
    const key = Array.isArray(options?.queryKey) ? options.queryKey : [];
    const data = key[0] === "usage-quota-windows" ? harness.quota
      : key[0] === "dashboard" ? harness.dashboard
        : key[0] === "budgets" ? harness.budgets
          : key[0] === "usage-by-provider" ? harness.provider
            : undefined;
    return { data, isLoading: false, isError: false, refetch: harness.refetch };
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { id: "company-1", name: "Research Company", issuePrefix: "RES" } }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const quotaFixture = [
  { provider: "anthropic", source: "oauth", ok: true, windows: [
    { label: "Current session", usedPercent: 78, resetsAt: null, valueLabel: null },
    { label: "Extra usage", usedPercent: null, resetsAt: null, valueLabel: "Not enabled" },
  ] },
  { provider: "codex", source: "oauth", ok: true, windows: [
    { label: "Credits", usedPercent: null, resetsAt: null, valueLabel: "$4.20 remaining" },
  ] },
];

function setLoaded(overrides: { quota?: unknown; dashboard?: unknown; budgets?: unknown; provider?: unknown } = {}) {
  harness.quota = overrides.quota === undefined ? quotaFixture : overrides.quota;
  harness.dashboard = overrides.dashboard === undefined
    ? { costs: { monthSpendCents: 4000, monthBudgetCents: 10_000, monthUtilizationPercent: 40 } }
    : overrides.dashboard;
  harness.budgets = overrides.budgets === undefined ? { policies: [] } : overrides.budgets;
  harness.provider = overrides.provider === undefined ? [] : overrides.provider;
}

function renderCard({ companyId = "company-1", compact = false }: { companyId?: string | null; compact?: boolean } = {}) {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={["/RES/missions"]}>
      <TooltipProvider>
        <SidebarUsageQuotaCard companyId={companyId} compact={compact} />
      </TooltipProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  harness.returnUndefined = false;
  harness.refetch.mockReset();
  setLoaded();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SidebarUsageQuotaCard expanded mode", () => {
  it("renders subscription and budget SVG bars, credit note, and costs links", () => {
    const html = renderCard();
    expect(html).toContain("사용량 · 크레딧");
    expect(html).toContain("사용 78%");
    expect(html.match(/viewBox="0 0 120 10"/g)).toHaveLength(2);
    expect(html.match(/preserveAspectRatio="none"/g)).toHaveLength(2);
    expect(html.match(/<line[^>]+vector-effect="non-scaling-stroke"/g)).toHaveLength(2);
    expect(html).toContain("Anthropic · Current session");
    expect(html).toContain("월간 예산");
    expect(html).toContain("$40.00 / $100.00");
    expect(html).toContain('aria-label="월간 예산 사용 40% · 남음 60% · $40.00 / $100.00"');
    expect(html).toContain("$4.20 remaining");
    expect(html).toContain('href="/RES/costs?tab=providers"');
    expect(html).toContain('href="/RES/costs?tab=budgets"');
    expect(html).toContain("tabular-nums");
  });

  it("renders unlimited monthly budget as spend-only without a fake percent bar", () => {
    setLoaded({ dashboard: { costs: { monthSpendCents: 500, monthBudgetCents: 0, monthUtilizationPercent: 0 } } });
    const html = renderCard();
    expect(html).toContain("당월 지출");
    expect(html).toContain("$5.00");
    expect(html).toContain("한도 설정");
    expect(html).not.toContain("$5.00 /");
    expect(html).not.toContain("사용 100%");
    expect(html.match(/viewBox="0 0 120 10"/g)).toHaveLength(1);
  });

  it("shows honest pending and error probe states without subscription data", () => {
    setLoaded({ quota: [{ provider: "claude", source: "oauth", ok: false, error: "auth failed", windows: [] }] });
    const errorHtml = renderCard();
    expect(errorHtml).toContain("구독 한도");
    expect(errorHtml).toContain("확인 필요");
    expect(errorHtml).toContain("프로바이더 응답 오류");

    setLoaded({ quota: [{ provider: "claude", source: "oauth", ok: false, error: "quota refresh in progress", windows: [] }] });
    const pendingHtml = renderCard();
    expect(pendingHtml).toContain("갱신 중");
    expect(pendingHtml).toContain("프로바이더 응답 대기");
  });
});

describe("SidebarUsageQuotaCard compact mode and guards", () => {
  it("renders remaining-percent dual rings inside an accessible costs link", () => {
    const html = renderCard({ compact: true });
    expect(html).toContain('data-ring="subscription"');
    expect(html).toContain('data-ring="budget"');
    expect(html).toContain('stroke-dasharray="22 100"');
    expect(html).toContain('stroke-dasharray="60 100"');
    expect(html).not.toContain('stroke-dasharray="78 100"');
    expect(html).toContain('href="/RES/costs?tab=providers"');
    expect(html).toContain("구독: 사용 78% · 남음 22%");
    expect(html).toContain("월간 예산: 사용 40% · 남음 60%");
  });

  it("uses independent subscription and budget warn thresholds in compact dual rings", () => {
    setLoaded({
      dashboard: { costs: { monthSpendCents: 7_800, monthBudgetCents: 10_000, monthUtilizationPercent: 78 } },
      budgets: { policies: [{ policyId: "company-policy", scopeType: "company", scopeId: "company-1", scopeName: "Company", metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10_000, observedAmount: 7_800, remainingAmount: 2_200, utilizationPercent: 78, warnPercent: 80, isActive: true, status: "ok" }] },
    });
    const html = renderCard({ compact: true });
    expect(html).toContain('data-ring="subscription" style="stroke:var(--pw-token-warning)"');
    expect(html).toContain('data-ring="budget" style="stroke:var(--pw-token-success)"');
  });

  it("keeps a neutral center mark for budget-only compact data without probe issues", () => {
    setLoaded({ quota: [] });
    const html = renderCard({ compact: true });
    expect(html).toContain('data-ring="budget"');
    expect(html).toContain(">%</text>");
    expect(html).not.toContain(">!</text>");
  });

  it("returns null cleanly for null companyId or an undefined useQuery result", () => {
    expect(() => renderCard({ companyId: null })).not.toThrow();
    expect(renderCard({ companyId: null })).toBe("");
    harness.returnUndefined = true;
    expect(() => renderCard()).not.toThrow();
    expect(renderCard()).toBe("");
  });

  it("returns null in compact empty state and a slim settings link in expanded empty state", () => {
    setLoaded({ quota: [], dashboard: null, budgets: null, provider: [] });
    expect(renderCard({ compact: true })).toBe("");
    const expanded = renderCard();
    expect(expanded).toContain("사용량 · 예산 설정");
    expect(expanded).toContain('href="/RES/costs?tab=budgets"');
  });
});

describe("bounded quota refresh retry", () => {
  it("bounds pending retries per company and resets the three-poll budget on company switch", async () => {
    vi.useFakeTimers();
    setLoaded({ quota: [{ provider: "claude", source: "oauth", ok: false, error: "quota refresh in progress", windows: [] }] });
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    const render = (companyId: string) => root.render(
      <MemoryRouter initialEntries={["/RES/missions"]}>
        <TooltipProvider><SidebarUsageQuotaCard companyId={companyId} compact={false} /></TooltipProvider>
      </MemoryRouter>,
    );
    await act(async () => { render("company-1"); });
    expect(host.textContent).toContain("갱신 중");
    expect(harness.refetch).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(2_500); });
    expect(harness.refetch).toHaveBeenCalledTimes(1);
    await act(async () => { render("company-2"); });
    for (const expected of [2, 3, 4]) {
      await act(async () => { vi.advanceTimersByTime(2_500); });
      expect(harness.refetch).toHaveBeenCalledTimes(expected);
    }
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(harness.refetch).toHaveBeenCalledTimes(4);
    await act(async () => root.unmount());
    host.remove();
  });
});

describe("static source audit", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const readSrc = (rel: string) => readFileSync(path.resolve(here, rel), "utf8");
  const lineCount = (src: string) => src.split("\n").length - (src.endsWith("\n") ? 1 : 0);

  it("keeps the card and Sidebar within token, styling, and line-count gates", () => {
    const card = readSrc("../SidebarUsageQuotaCard.tsx");
    const sidebar = readSrc("../Sidebar.tsx");
    const tokensCss = readSrc("../../styles/paperwork-tokens.css");
    const declared = new Set(Array.from(tokensCss.matchAll(/(--pw-token-[a-z0-9-]+)\s*:/g), (match) => match[1]));
    const allowed = new Set([
      "--pw-token-success", "--pw-token-warning", "--pw-token-danger",
      "--pw-token-success-text", "--pw-token-warning-text", "--pw-token-danger-text",
      "--pw-token-ring-track", "--pw-token-border-strong", "--pw-token-text-muted",
    ]);
    expect(lineCount(card)).toBeLessThan(255);
    expect(lineCount(sidebar)).toBeLessThan(1000);
    expect(lineCount(sidebar)).toBeLessThanOrEqual(297);
    expect(card.match(/#[0-9a-fA-F]{3,8}\b/)).toBeNull();
    expect(card.match(new RegExp(`\\b${"slate"}-`))).toBeNull();
    expect(card.match(/\btext-\[\d+(?:\.\d+)?px\]/)).toBeNull();
    for (const ref of card.matchAll(/var\((--pw-token-[a-z0-9-]+)\)/g)) {
      expect(declared.has(ref[1]!), `undeclared token ${ref[1]}`).toBe(true);
      expect(allowed.has(ref[1]!), `unapproved token ${ref[1]}`).toBe(true);
    }
    expect(sidebar.match(/\btext-\[\d+(?:\.\d+)?px\]/g)).toHaveLength(6);
  });
});
