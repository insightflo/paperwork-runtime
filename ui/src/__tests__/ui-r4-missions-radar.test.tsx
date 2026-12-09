/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Missions } from "../pages/Missions";
import { MissionFleetRadar } from "../components/missions/MissionFleetRadar";
import { buildMissionUrlSearch, readMissionUrlState } from "../lib/missions-url-sync";
import type { MissionListItem } from "../api/missions";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const MISSIONS = [
  {
    id: "m-zeta", companyId: "company-1", ownerAgentId: "agent-1", title: "Zeta Launch",
    description: "Active launch pipeline", status: "active", goalId: null, project: null,
    startedAt: null, completedAt: null,
    createdAt: "2026-12-01T08:00:00.000Z", updatedAt: "2026-12-05T10:00:00.000Z",
  },
  {
    id: "m-alpha", companyId: "company-1", ownerAgentId: "agent-1", title: "Alpha Planning",
    description: "Planning phase", status: "planning", goalId: null, project: null,
    startedAt: null, completedAt: null,
    createdAt: "2026-12-02T08:00:00.000Z", updatedAt: "2026-12-04T10:00:00.000Z",
  },
  {
    id: "m-blocked", companyId: "company-1", ownerAgentId: "agent-2", title: "Gate Blocked",
    description: "Waiting on approval gate", status: "active", goalId: null, project: null,
    startedAt: null, completedAt: null,
    createdAt: "2026-12-03T08:00:00.000Z", updatedAt: "2026-12-03T10:00:00.000Z",
  },
  {
    id: "m-paused", companyId: "company-1", ownerAgentId: "agent-2", title: "Paused Review",
    description: "Paused by operator", status: "paused", goalId: null, project: null,
    startedAt: null, completedAt: null,
    createdAt: "2026-12-04T08:00:00.000Z", updatedAt: "2026-12-02T10:00:00.000Z",
  },
  {
    id: "m-failed", companyId: "company-1", ownerAgentId: "agent-1", title: "Cancelled Run",
    description: "Aborted mission", status: "cancelled", goalId: null, project: null,
    startedAt: null, completedAt: null,
    createdAt: "2026-12-05T08:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  },
  {
    id: "m-done", companyId: "company-1", ownerAgentId: "agent-1", title: "Beta Shipped",
    description: "Completed rollout", status: "completed", goalId: null, project: null,
    startedAt: null, completedAt: null,
    createdAt: "2026-12-06T08:00:00.000Z", updatedAt: "2026-12-06T10:00:00.000Z",
  },
];

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => {
    const settled = (data: unknown) => ({ data, isLoading: false, isFetching: false, error: null, refetch: vi.fn() });
    if (queryKey[0] === "missions") {
      return settled(queryKey[1] === "detail" ? [] : MISSIONS);
    }
    if (queryKey[0] === "agents") {
      return settled([
        { id: "agent-1", name: "Lead Executor" },
        { id: "agent-2", name: "QA Verifier" },
      ]);
    }
    if (queryKey[0] === "operator-decisions") {
      return settled({
        data: [{ id: "dec-1", title: "Approve gate", sourceContext: { missionId: "m-blocked" }, continuation: null }],
        page: { nextCursor: null },
      });
    }
    return settled(undefined);
  },
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", canWrite: true }) }));
vi.mock("../context/DialogContext", () => ({ useDialog: () => ({ openNewMission: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../components/EmptyState", () => ({
  EmptyState: ({ message, action, onAction }: { message: string; action?: string; onAction?: () => void }) => (
    <div><span>{message}</span>{action && <button type="button" onClick={onAction}>{action}</button>}</div>
  ),
}));
vi.mock("../components/PageSkeleton", () => ({ PageSkeleton: () => <div data-testid="skeleton" /> }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, variant, size, ...props }: { children: ReactNode } & Record<string, unknown>) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("@/components/StatusBadge", () => ({ StatusBadge: ({ status }: { status: string }) => <span>{status}</span> }));

describe("UI Round 4 Track A: Missions URL sync & status filter tabs", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    window.history.replaceState(null, "", "/missions");
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    host?.remove();
    host = null;
    window.history.replaceState(null, "", "/");
  });

  async function mount(): Promise<HTMLElement> {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root?.render(<Missions />); });
    return host;
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  const rowIds = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("[data-mission-row]")).map((el) => el.getAttribute("data-mission-row"));

  it("omits defaults and preserves unrelated query parameters in URL helper", () => {
    expect(readMissionUrlState("?status=unknown&sort=invalid")).toEqual({
      status: "all",
      q: "",
      sort: "updatedAt:desc",
    });
    expect(
      buildMissionUrlSearch("?view=compact&ownerAgentId=agent-1", {
        status: "blocked",
        q: "gate",
        sort: "title:asc",
      }),
    ).toBe("?view=compact&ownerAgentId=agent-1&status=blocked&q=gate&sort=title%3Aasc");
    expect(
      buildMissionUrlSearch("?view=compact&status=blocked&q=gate&sort=title%3Aasc", {
        status: "all",
        q: "   ",
        sort: "updatedAt:desc",
      }),
    ).toBe("?view=compact");
  });

  it("renders accessible status tabs with tabular-nums live counts and filters missions", async () => {
    const container = await mount();
    const tablist = container.querySelector('[role="tablist"][aria-label="Mission status tabs"]');
    expect(tablist).not.toBeNull();

    const tabs = Array.from(tablist!.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.getAttribute("data-status-tab"))).toEqual([
      "all", "active", "blocked", "failed", "completed",
    ]);
    for (const tab of tabs) {
      expect(tab.getAttribute("type")).toBe("button");
      expect(tab.querySelector("[data-status-count]")?.className).toContain("tabular-nums");
    }

    expect(container.querySelector('[data-status-count="all"]')?.textContent).toBe("6");
    expect(container.querySelector('[data-status-count="active"]')?.textContent).toBe("2");
    expect(container.querySelector('[data-status-count="blocked"]')?.textContent).toBe("2");
    expect(container.querySelector('[data-status-count="failed"]')?.textContent).toBe("1");
    expect(container.querySelector('[data-status-count="completed"]')?.textContent).toBe("1");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-status-tab="blocked"]')?.click();
    });
    expect(container.querySelector('[data-status-tab="blocked"]')?.getAttribute("aria-selected")).toBe("true");
    expect(rowIds(container)).toEqual(["m-blocked", "m-paused"]);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-status-tab="failed"]')?.click();
    });
    expect(rowIds(container)).toEqual(["m-failed"]);

    // Keyboard ArrowRight moves from Failed -> Completed
    const failedTab = container.querySelector<HTMLButtonElement>('[data-status-tab="failed"]')!;
    await act(async () => {
      failedTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(container.querySelector('[data-status-tab="completed"]')?.getAttribute("aria-selected")).toBe("true");
    expect(rowIds(container)).toEqual(["m-done"]);
  });

  it("syncs status, q, and sort bidirectionally via replaceState, survives reload, and reacts to popstate", async () => {
    window.history.replaceState(null, "", "/missions?view=compact#top");
    const container = await mount();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-status-tab="active"]')?.click();
    });
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search missions"]')!;
    await act(async () => { setInputValue(searchInput, "alpha"); });
    const sortSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Sort missions"]')!;
    await act(async () => {
      sortSelect.value = "title:asc";
      sortSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const params = new URLSearchParams(window.location.search);
    expect(params.get("view")).toBe("compact");
    expect(params.get("status")).toBe("active");
    expect(params.get("q")).toBe("alpha");
    expect(params.get("sort")).toBe("title:asc");
    expect(window.location.hash).toBe("#top");
    expect(rowIds(container)).toEqual(["m-alpha"]);

    // Simulate reload by unmounting and remounting with the same URL
    await act(async () => root?.unmount());
    root = createRoot(container);
    await act(async () => { root?.render(<Missions />); });
    expect(container.querySelector('[data-status-tab="active"]')?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Search missions"]')?.value).toBe("alpha");
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Sort missions"]')?.value).toBe("title:asc");
    expect(rowIds(container)).toEqual(["m-alpha"]);

    // Simulate browser back/forward via popstate without triggering another replaceState
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    window.history.replaceState(null, "", "/missions?view=compact&status=all&sort=title:asc#top");
    replaceSpy.mockClear();
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-status-tab="all"]')?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Search missions"]')?.value).toBe("");
    expect(rowIds(container)[0]).toBe("m-alpha");
    replaceSpy.mockRestore();

    // Resetting back to defaults removes status/q/sort while keeping view=compact
    const remountedSort = container.querySelector<HTMLSelectElement>('select[aria-label="Sort missions"]')!;
    await act(async () => {
      remountedSort.value = "updatedAt:desc";
      remountedSort.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(window.location.search).toBe("?view=compact");
  });

  it("hides redundant status pills in MissionFleetRadar when hideStatusPills is set while keeping search and workflow controls", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const baseProps = {
      missions: MISSIONS as unknown as MissionListItem[],
      attentionMissionIds: new Set(["m-blocked"]),
      radarStatus: "all" as const,
      onRadarStatusChange: vi.fn(),
      searchQuery: "",
      onSearchQueryChange: vi.fn(),
      workflowFilter: "all",
      onWorkflowFilterChange: vi.fn(),
    };
    await act(async () => { root?.render(<MissionFleetRadar {...baseProps} hideStatusPills />); });
    expect(host.querySelector('[aria-label="Radar status filters"]')).toBeNull();
    expect(host.querySelectorAll("[data-radar-status]").length).toBe(0);
    expect(host.querySelector('input[aria-label="Search missions"]')).not.toBeNull();
    expect(host.querySelector('select[aria-label="Filter by workflow"]')).not.toBeNull();

    await act(async () => { root?.render(<MissionFleetRadar {...baseProps} />); });
    expect(host.querySelector('[aria-label="Radar status filters"]')).not.toBeNull();
    expect(host.querySelectorAll("[data-radar-status]").length).toBe(6);
  });

  it("wires Missions to hide duplicate radar status pills and keeps Layout bottom clearance above StickyLiveRunDock", async () => {
    const container = await mount();
    expect(container.querySelector('[role="tablist"][aria-label="Mission status tabs"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Radar status filters"]')).toBeNull();

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const missionsSrc = readFileSync(path.resolve(testDir, "../pages/Missions.tsx"), "utf8");
    const layoutSrc = readFileSync(path.resolve(testDir, "../components/Layout.tsx"), "utf8");
    const chromeSrc = readFileSync(path.resolve(testDir, "../components/LayoutChrome.tsx"), "utf8");
    expect(missionsSrc).toMatch(/<MissionFleetRadar\b[^>]*\bhideStatusPills\b/s);
    expect(layoutSrc).toMatch(/<main\b[\s\S]*?\b(?:md:)?pb-(?:16|20)\b/);
    expect(chromeSrc).toContain("bottom-[max(0.75rem,env(safe-area-inset-bottom))]");
    expect(chromeSrc).not.toMatch(/\bslate-\d+/);
    expect(chromeSrc).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
  });
});
