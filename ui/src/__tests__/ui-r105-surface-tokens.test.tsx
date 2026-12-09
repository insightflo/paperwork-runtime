/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSummary, FinanceEvent } from "@paperwork/shared";
import { RadialVelocityGauge } from "../components/dashboard/RadialVelocityGauge";
import { ActionRequiredStrip } from "../components/ActionRequiredStrip";
import { FinanceTimelineCard } from "../components/FinanceTimelineCard";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, className, ...rest }: { children: ReactNode; to: string; className?: string; [k: string]: unknown }) => (
    <a href={to} className={className} {...rest}>{children}</a>
  ),
}));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => readFileSync(path.resolve(HERE, rel), "utf8");

describe("UI R10.5 Track 3 — Warm Paper Dark Cards & Mobile Dashboard Containment", () => {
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

  it("enforces zero raw hex colors, zero cool slate classes, and declared --pw-token-* usage", () => {
    const tokensCss = readSrc("../styles/paperwork-tokens.css");
    const declaredTokens = new Set(Array.from(tokensCss.matchAll(/(--pw-token-[a-z0-9-]+)\s*:/g), (m) => m[1]));
    const rawHexRe = /#[0-9a-fA-F]{3,8}\b/g;
    const slateRe = new RegExp(`\\b${"slate"}-`, "g");
    const targets = [
      "../components/dashboard/RadialVelocityGauge.tsx",
      "../components/ActionRequiredStrip.tsx",
      "../components/FinanceTimelineCard.tsx",
      "../pages/Dashboard.tsx",
    ];

    for (const rel of targets) {
      const src = readSrc(rel);
      expect(src.match(rawHexRe), `${rel} contains raw hex`).toBeNull();
      expect(src.match(slateRe), `${rel} contains cool slate class`).toBeNull();
      for (const ref of src.matchAll(/var\((--pw-token-[a-z0-9-]+)\)/g)) {
        expect(declaredTokens.has(ref[1]!), `${rel} references undeclared token ${ref[1]}`).toBe(true);
      }
    }
  });

  it("enforces mobile horizontal overflow containment in Dashboard.tsx", () => {
    const dashboardSrc = readSrc("../pages/Dashboard.tsx");
    expect(dashboardSrc).toMatch(/min-w-0\s+max-w-full\s+space-y-4\s+overflow-x-clip/);
    expect(dashboardSrc).toContain("flex-wrap");
    expect(dashboardSrc.split("\n").length - (dashboardSrc.endsWith("\n") ? 1 : 0)).toBeLessThanOrEqual(368);
  });

  it("renders RadialVelocityGauge, ActionRequiredStrip, and FinanceTimelineCard cleanly with Warm Paper surfaces", () => {
    const summary = {
      agents: { active: 2, running: 1, paused: 0, error: 1 },
      tasks: { open: 1, inProgress: 1, blocked: 1, done: 2 },
      costs: { monthSpendCents: 1200, monthBudgetCents: 5000, monthUtilizationPercent: 24 },
      pendingApprovals: 2,
      budgets: { activeIncidents: 1, pendingApprovals: 0, pausedAgents: 1, pausedProjects: 0 },
    } as DashboardSummary;

    const events: FinanceEvent[] = [
      {
        id: "fe-1",
        companyId: "c-1",
        agentId: null,
        issueId: null,
        projectId: null,
        goalId: null,
        heartbeatRunId: null,
        costEventId: null,
        billingCode: null,
        biller: "anthropic",
        provider: "anthropic",
        executionAdapterType: null,
        eventKind: "credit_purchase",
        direction: "credit",
        quantity: null,
        unit: null,
        amountCents: 2500,
        currency: "USD",
        occurredAt: new Date("2026-12-09T02:00:00Z"),
        description: "Monthly prepaid credit",
        model: "claude-sonnet-4-6",
        externalInvoiceId: "inv_105",
        region: "us-east",
        pricingTier: "standard",
        estimated: true,
        metadataJson: null,
        createdAt: new Date("2026-12-09T02:00:00Z"),
      },
    ];

    render(
      <div>
        <RadialVelocityGauge
          tokensPerHour={480_000}
          peakTokensPerHour={960_000}
          totalTokens={1_200_000}
          avgTokensPerBucket={120_000}
          activeWorkers={2}
          hostLabel="studio-m4"
        />
        <ActionRequiredStrip data={summary} />
        <FinanceTimelineCard rows={events} />
      </div>,
    );

    const gaugeCard = container.querySelector(".tactile-card")!;
    expect(gaugeCard.className).toContain("bg-card");
    expect(gaugeCard.className).toContain("overflow-hidden");
    expect(container.querySelector("svg")?.getAttribute("class")).toContain("max-w-full");

    const strip = container.querySelector('[data-testid="dashboard-action-required"]')!;
    expect(strip.className).toContain("bg-card");
    expect(strip.className).toContain("min-w-0");
    expect(strip.textContent).toContain("Action required");

    expect(container.textContent).toContain("Recent financial events");
    expect(container.textContent).toContain("Monthly prepaid credit");
    expect(container.textContent).toContain("estimated");

    render(<FinanceTimelineCard rows={[]} emptyMessage="No events yet." />);
    expect(container.textContent).toContain("No events yet.");
  });
});
