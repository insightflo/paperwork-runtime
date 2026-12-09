/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, BudgetIncident, ProviderQuotaResult } from "@paperwork/shared";
import type { DashboardUsageShare } from "@/api/dashboard";
import { UsageTreemap } from "../components/dashboard/UsageTreemap";
import { HealthAndQuotaPanel } from "../components/dashboard/HealthAndQuotaPanel";
import { BudgetBurnCard, budgetUtilizationTone } from "../components/BudgetBurnCard";
import { BudgetIncidentCard } from "../components/BudgetIncidentCard";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, className, ...rest }: { children: ReactNode; to: string; className?: string; [k: string]: unknown }) => (
    <a href={to} className={className} {...rest}>{children}</a>
  ),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
});

const render = (node: ReactNode) => act(() => { root.render(node); });

describe("UI Round 9 Track 4 — Telemetry Drill-Downs & Warm-Paper Cards", () => {
  it("UsageTreemap renders keyboard-focusable /costs filtered links across project and agent modes", () => {
    const projectShares: DashboardUsageShare[] = [
      { id: "proj-1", name: "Core Runtime", tokens: 700_000, costCents: 310, runs: 6, sharePct: 70 },
      { id: null, name: "Unassigned", tokens: 300_000, costCents: 115, runs: 3, sharePct: 30 },
    ];
    const agentShares: DashboardUsageShare[] = [
      { id: "ag-1", name: "Codex Builder", tokens: 620_000, costCents: 270, runs: 5, sharePct: 62 },
    ];
    render(<UsageTreemap projectShares={projectShares} agentShares={agentShares} />);

    const projectLinks = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[href^="/costs?"]'));
    expect(projectLinks.map((a) => a.getAttribute("href"))).toEqual([
      "/costs?scope=project&projectId=proj-1",
      "/costs?scope=project&q=Unassigned",
    ]);
    for (const link of projectLinks) expect(link.className).toContain("focus-visible:ring-2");

    act(() => { projectLinks[1]!.focus(); });
    expect(document.activeElement).toBe(projectLinks[1]);
    expect(container.textContent).toContain("30.0%");

    const agentTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((b) => b.textContent === "에이전트");
    act(() => { agentTab!.click(); });
    expect(container.querySelector<HTMLAnchorElement>('a[href^="/costs?"]')?.getAttribute("href")).toBe(
      "/costs?scope=agent&agentId=ag-1",
    );

    render(<UsageTreemap projectShares={[]} agentShares={[]} />);
    expect(container.querySelector<HTMLAnchorElement>('a[href="/costs"]')).not.toBeNull();
  });

  it("HealthAndQuotaPanel exposes /costs provider drill-down links in header, quota cards, and empty state", () => {
    const quotas: ProviderQuotaResult[] = [
      { provider: "anthropic", source: "oauth", ok: true, windows: [{ label: "5h", usedPercent: 82, resetsAt: null, valueLabel: null }] },
      { provider: "openai", source: "oauth", ok: true, windows: [{ label: "5h", usedPercent: 95, resetsAt: null, valueLabel: null }] },
    ];
    render(<HealthAndQuotaPanel window="6h" onWindowChange={vi.fn()} quotas={quotas} />);

    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[href^="/costs"]'));
    const hrefs = links.map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/costs?tab=providers",
      "/costs?tab=providers&provider=openai",
      "/costs?tab=providers&provider=anthropic",
    ]);
    for (const link of links) expect(link.className).toContain("focus-visible:ring-2");

    render(<HealthAndQuotaPanel window="6h" onWindowChange={vi.fn()} quotas={[]} />);
    expect(container.querySelectorAll('a[href="/costs?tab=providers"]').length).toBeGreaterThanOrEqual(2);
  });

  it("BudgetBurnCard applies tabular-nums, /costs deep link, and warm-paper utilization tones", () => {
    const agents = [{ id: "a1", urlKey: "codex", name: "Codex", spentMonthlyCents: 4200, budgetMonthlyCents: 5000 } as Agent];
    render(<BudgetBurnCard agents={agents} monthSpendCents={4200} monthBudgetCents={5000} />);

    expect(container.querySelector("section")?.className).toContain("tabular-nums");
    const costsLink = container.querySelector<HTMLAnchorElement>('a[href="/costs?tab=budgets"]');
    expect(costsLink?.className).toContain("focus-visible:ring-2");
    expect(budgetUtilizationTone(100)).toContain("var(--pw-token-danger)");
    expect(budgetUtilizationTone(85)).toContain("var(--pw-token-warning)");
    expect(budgetUtilizationTone(40)).toContain("var(--pw-token-success)");
  });

  it("BudgetIncidentCard supports tabular-nums, /costs deep link, accessible triggers, and IME-safe Enter", () => {
    const onRaiseAndResume = vi.fn();
    const onKeepPaused = vi.fn();
    const incident: BudgetIncident = {
      id: "inc-1", companyId: "c1", policyId: "pol-1", scopeType: "agent", scopeId: "a1", scopeName: "Codex Builder",
      metric: "billed_cents", windowKind: "calendar_month_utc", windowStart: new Date("2026-12-01T00:00:00Z"),
      windowEnd: new Date("2027-01-01T00:00:00Z"), thresholdType: "hard", amountLimit: 5000, amountObserved: 5200,
      status: "open", approvalId: null, approvalStatus: null, resolvedAt: null,
      createdAt: new Date("2026-12-05T00:00:00Z"), updatedAt: new Date("2026-12-05T00:00:00Z"),
    };

    render(<BudgetIncidentCard incident={incident} onRaiseAndResume={onRaiseAndResume} onKeepPaused={onKeepPaused} />);

    const costsLink = container.querySelector<HTMLAnchorElement>('a[href="/costs?tab=budgets"]');
    expect(costsLink?.className).toContain("focus-visible:ring-2");

    const label = container.querySelector("label");
    const input = container.querySelector<HTMLInputElement>("input")!;
    expect(label?.getAttribute("for")).toBe(input.id);
    expect(input.className).toContain("tabular-nums");

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(btn.type).toBe("button");
      expect(btn.className).toContain("focus-visible:ring-2");
    }

    const composingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
    Object.defineProperty(composingEnter, "isComposing", { value: true });
    act(() => { input.dispatchEvent(composingEnter); });
    expect(onRaiseAndResume).not.toHaveBeenCalled();

    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onRaiseAndResume).toHaveBeenCalledWith(6200);

    act(() => { buttons[1]!.click(); });
    expect(onKeepPaused).toHaveBeenCalledTimes(1);
  });

  it("keeps zero raw hex literals and zero cool gray utility classes across all 4 components", () => {
    const rawHexRe = /#[0-9a-fA-F]{3,8}\b/;
    const coolGrayRe = new RegExp(`\\b${"slate"}-`);
    const files = [
      "../components/dashboard/UsageTreemap.tsx",
      "../components/dashboard/HealthAndQuotaPanel.tsx",
      "../components/BudgetBurnCard.tsx",
      "../components/BudgetIncidentCard.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(__dirname, rel), "utf8");
      expect(src, `${rel} raw hex`).not.toMatch(rawHexRe);
      expect(src, `${rel} cool gray`).not.toMatch(coolGrayRe);
    }
  });
});
