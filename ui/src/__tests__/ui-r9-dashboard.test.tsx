/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "../pages/Dashboard";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let activeCompanyId = "company-a";

const SUMMARY = {
  agents: { active: 2, running: 1, paused: 0, error: 0 },
  tasks: { open: 3, inProgress: 2, blocked: 1, done: 5 },
  costs: { monthSpendCents: 4200, monthBudgetCents: 10000 },
  pendingApprovals: 1,
  budgets: { pendingApprovals: 0 },
};

const TELEMETRY = {
  velocity: { tokensPerHour: 120_000, peakTokensPerHour: 240_000, totalTokens: 650_000, avgTokensPerBucket: 40_000, totalCostCents: 120, totalRuns: 4 },
  models: ["claude-sonnet", "gemini-pro"],
  buckets: [],
  projectShares: [],
  agentShares: [],
  liveSessions: [{ runId: "r-1", agentId: "a-1", agentName: "Worker", status: "running", startedAt: "2026-12-09T00:00:00.000Z" }],
  host: { cpuPct: 22, memPct: 45, activeRuns: 1, hostname: "dev-box" },
};

vi.mock("@tanstack/react-query", () => ({
  keepPreviousData: undefined,
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => {
    const ok = (data: unknown) => ({ data, isLoading: false, isError: false, error: null });
    if (queryKey[0] === "dashboard" && queryKey[2] === "telemetry") return ok(TELEMETRY);
    if (queryKey[0] === "dashboard" && queryKey[2] === "dgate") return ok({ summary: { activeRuns: 2, pendingGates: 1 } });
    if (queryKey[0] === "dashboard") return ok(SUMMARY);
    if (queryKey[0] === "agents") return ok([{ id: "a-1", name: "Worker" }]);
    if (queryKey[0] === "missions") return ok([{ id: "m-1", title: "Alpha Mission", status: "active", createdAt: "2026-12-08T00:00:00.000Z" }]);
    if (queryKey[0] === "issues") return ok([{ id: "i-1", identifier: "PW-1", title: "Ship collapsible", status: "in_progress", priority: "high", assigneeAgentId: "a-1", updatedAt: "2026-12-09T00:00:00.000Z" }]);
    if (queryKey[0] === "operator-decisions") return ok({ data: [], page: { nextCursor: null } });
    return ok([]);
  },
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
}));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: activeCompanyId, companies: [{ id: "company-a" }, { id: "company-b" }] }) }));
vi.mock("../context/DialogContext", () => ({ useDialog: () => ({ openOnboarding: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../components/ActionRequiredStrip", () => ({ ActionRequiredStrip: () => <div data-testid="action-strip" /> }));
vi.mock("../components/HarnessDiagnosisCard", () => ({ HarnessDiagnosisCard: () => <div data-testid="harness-diag" /> }));
vi.mock("../components/HarnessProposalsCard", () => ({ HarnessProposalsCard: () => <div data-testid="harness-prop" /> }));
vi.mock("../components/dashboard/RadialVelocityGauge", () => ({ RadialVelocityGauge: () => <div data-testid="velocity-gauge" /> }));
vi.mock("../components/dashboard/HealthAndQuotaPanel", () => ({
  HealthAndQuotaPanel: ({ window: win, onWindowChange }: { window: string; onWindowChange: (w: "10m" | "1h" | "6h" | "24h") => void }) => (
    <div data-testid="health-panel" data-window={win}>
      <button type="button" data-testid="win-24h" onClick={() => onWindowChange("24h")}>24h</button>
    </div>
  ),
}));
vi.mock("../components/dashboard/TokenFlowChart", () => ({ TokenFlowChart: () => <div data-testid="token-flow" /> }));
vi.mock("../components/dashboard/UsageTreemap", () => ({ UsageTreemap: () => <div data-testid="usage-treemap" /> }));
vi.mock("../components/dashboard/LiveSessionsTable", () => ({ LiveSessionsTable: () => <div data-testid="live-sessions" /> }));
vi.mock("../components/dashboard/DgateMonitorPanel", () => ({ DgateMonitorPanel: () => <div data-testid="dgate-panel" /> }));
vi.mock("../components/StatusBadge", () => ({ StatusBadge: ({ status }: { status: string }) => <span>{status}</span> }));
vi.mock("../components/StatusIcon", () => ({ StatusIcon: () => <span /> }));
vi.mock("../components/PriorityIcon", () => ({ PriorityIcon: () => <span /> }));
vi.mock("../components/Identity", () => ({ Identity: ({ name }: { name: string }) => <span>{name}</span> }));

describe("UI Round 9 Track 1: Dashboard persisted collapsible sections & command header", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    activeCompanyId = "company-a";
    window.localStorage.clear();
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    host?.remove();
    host = null;
  });

  async function mount(): Promise<HTMLElement> {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root?.render(<Dashboard />); });
    return host;
  }

  it("collapses/expands sections with aria-expanded, aria-controls, tabular KPI badge, and company-scoped persistence", async () => {
    const el = await mount();
    const toggle = el.querySelector<HTMLButtonElement>('[data-testid="dashboard-section-toggle-telemetry"]')!;
    expect(toggle.type).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const panelId = toggle.getAttribute("aria-controls")!;
    expect(el.querySelector(`#${panelId}`)?.hasAttribute("hidden")).toBe(false);
    expect(el.querySelector('[data-testid="velocity-gauge"]')).not.toBeNull();

    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector(`#${panelId}`)?.hasAttribute("hidden")).toBe(true);
    expect(el.querySelector('[data-testid="velocity-gauge"]')).toBeNull();

    const summary = el.querySelector('[data-testid="dashboard-section-summary-telemetry"]')!;
    expect(summary.className).toContain("tabular-nums");
    expect(summary.textContent).toContain("120.0k/h");

    // Survives remount for same company
    await act(async () => root?.unmount());
    root = createRoot(el);
    await act(async () => { root?.render(<Dashboard />); });
    expect(el.querySelector('[data-testid="dashboard-section-toggle-telemetry"]')?.getAttribute("aria-expanded")).toBe("false");

    // Different company starts expanded (isolated storage key)
    activeCompanyId = "company-b";
    await act(async () => root?.unmount());
    root = createRoot(el);
    await act(async () => { root?.render(<Dashboard />); });
    expect(el.querySelector('[data-testid="dashboard-section-toggle-telemetry"]')?.getAttribute("aria-expanded")).toBe("true");
  });

  it("supports expand-all and collapse-all in DashboardCommandHeader and persists telemetryWindow & bottomTab", async () => {
    const el = await mount();
    await act(async () => { el.querySelector<HTMLButtonElement>('[data-testid="win-24h"]')?.click(); });
    expect(el.querySelector('[data-testid="health-panel"]')?.getAttribute("data-window")).toBe("24h");

    const dgateTab = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="tab"]'))[1]!;
    await act(async () => { dgateTab.click(); });
    expect(el.querySelector('[data-testid="dgate-panel"]')).not.toBeNull();

    const toggleAll = el.querySelector<HTMLButtonElement>('[data-testid="dashboard-sections-toggle-all"]')!;
    expect(toggleAll.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { toggleAll.click(); });
    expect(toggleAll.getAttribute("aria-pressed")).toBe("true");
    for (const id of ["telemetry", "flow", "live", "recent"]) {
      expect(el.querySelector(`[data-testid="dashboard-section-toggle-${id}"]`)?.getAttribute("aria-expanded")).toBe("false");
    }

    await act(async () => { toggleAll.click(); });
    expect(toggleAll.getAttribute("aria-pressed")).toBe("false");
    for (const id of ["telemetry", "flow", "live", "recent"]) {
      expect(el.querySelector(`[data-testid="dashboard-section-toggle-${id}"]`)?.getAttribute("aria-expanded")).toBe("true");
    }

    // Reload preserves 24h window and dgate tab
    await act(async () => root?.unmount());
    root = createRoot(el);
    await act(async () => { root?.render(<Dashboard />); });
    expect(el.querySelector('[data-testid="health-panel"]')?.getAttribute("data-window")).toBe("24h");
    expect(el.querySelector('[data-testid="dgate-panel"]')).not.toBeNull();
  });

  it("enforces zero raw hex literals and zero cool slate classes across all Track 1 UI files", () => {
    const uiSrc = path.resolve(__dirname, "..");
    const files = [
      "pages/Dashboard.tsx",
      "components/DashboardCommandHeader.tsx",
      "components/dashboard/DashboardCollapsibleSection.tsx",
      "hooks/usePersistedCollapsible.ts",
    ];
    const hexRe = /#[0-9a-fA-F]{3,8}\b/g;
    const slateRe = new RegExp("\\bslate" + "-", "g");
    for (const rel of files) {
      const content = readFileSync(path.join(uiSrc, rel), "utf8");
      expect(content.match(hexRe), `${rel} contains raw hex`).toBeNull();
      expect(content.match(slateRe), `${rel} contains cool slate class`).toBeNull();
    }
  });
});
