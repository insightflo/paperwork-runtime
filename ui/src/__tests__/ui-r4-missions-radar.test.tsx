/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Missions } from "../pages/Missions";
import { buildMissionUrlSearch, parseMissionStatusTab, readMissionUrlState } from "../lib/missions-url-sync";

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

  it("omits defaults, maps legacy aliases, and preserves unrelated query parameters in URL helper", () => {
    expect(readMissionUrlState("?status=unknown&sort=invalid")).toEqual({
      status: "all",
      q: "",
      sort: "updatedAt:desc",
    });
    expect(parseMissionStatusTab("blocked")).toBe("need");
    expect(parseMissionStatusTab("active")).toBe("run");
    expect(parseMissionStatusTab("planning")).toBe("wait");
    expect(parseMissionStatusTab("paused")).toBe("wait");
    expect(parseMissionStatusTab("completed")).toBe("done");
    expect(parseMissionStatusTab("failed")).toBe("cancelled");
    expect(
      buildMissionUrlSearch("?view=compact&ownerAgentId=agent-1", {
        status: "need",
        q: "gate",
        sort: "title:asc",
      }),
    ).toBe("?view=compact&ownerAgentId=agent-1&status=need&q=gate&sort=title%3Aasc");
    expect(
      buildMissionUrlSearch("?view=compact&status=need&q=gate&sort=title%3Aasc", {
        status: "all",
        q: "   ",
        sort: "updatedAt:desc",
      }),
    ).toBe("?view=compact");
  });

  it("renders a single unified Korean MissionFleetRadar tablist with tabular-nums counts and filters all 6 buckets", async () => {
    const container = await mount();
    expect(container.querySelector("[data-mission-status-tabs]")).toBeNull();

    const tablist = container.querySelector('[role="tablist"][aria-label="Radar status filters"]');
    expect(tablist).not.toBeNull();

    const tabs = Array.from(tablist!.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.getAttribute("data-radar-status"))).toEqual([
      "all", "need", "run", "wait", "done", "cancelled",
    ]);
    for (const tab of tabs) {
      expect(tab.getAttribute("type")).toBe("button");
      expect(tab.querySelector(".tabular-nums")).not.toBeNull();
    }

    expect(container.querySelector('[data-radar-status="all"]')?.textContent).toBe("전체6");
    expect(container.querySelector('[data-radar-status="need"]')?.textContent).toBe("개입 필요1");
    expect(container.querySelector('[data-radar-status="run"]')?.textContent).toBe("실행 중1");
    expect(container.querySelector('[data-radar-status="wait"]')?.textContent).toBe("대기2");
    expect(container.querySelector('[data-radar-status="done"]')?.textContent).toBe("완료1");
    expect(container.querySelector('[data-radar-status="cancelled"]')?.textContent).toBe("취소됨1");

    const cases: Array<[string, string[]]> = [
      ["need", ["m-blocked"]],
      ["run", ["m-zeta"]],
      ["wait", ["m-alpha", "m-paused"]],
      ["done", ["m-done"]],
      ["cancelled", ["m-failed"]],
    ];
    for (const [bucket, expected] of cases) {
      await act(async () => {
        container.querySelector<HTMLButtonElement>(`[data-radar-status="${bucket}"]`)?.click();
      });
      expect(container.querySelector(`[data-radar-status="${bucket}"]`)?.getAttribute("aria-selected")).toBe("true");
      expect(new URLSearchParams(window.location.search).get("status")).toBe(bucket);
      expect(rowIds(container)).toEqual(expected);
    }

    // Keyboard ArrowRight wraps from cancelled -> all, then moves to need with focus
    const doneTab = container.querySelector<HTMLButtonElement>('[data-radar-status="done"]')!;
    await act(async () => {
      doneTab.click();
      doneTab.focus();
    });
    await act(async () => {
      doneTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const cancelledTab = container.querySelector<HTMLButtonElement>('[data-radar-status="cancelled"]')!;
    expect(cancelledTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(cancelledTab);
    expect(rowIds(container)).toEqual(["m-failed"]);
  });

  it("syncs status, q, and sort bidirectionally via replaceState, parses legacy URL status, survives reload, and reacts to popstate", async () => {
    window.history.replaceState(null, "", "/missions?view=compact&status=blocked#top");
    const container = await mount();
    expect(container.querySelector('[data-radar-status="need"]')?.getAttribute("aria-selected")).toBe("true");
    expect(rowIds(container)).toEqual(["m-blocked"]);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-radar-status="wait"]')?.click();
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
    expect(params.get("status")).toBe("wait");
    expect(params.get("q")).toBe("alpha");
    expect(params.get("sort")).toBe("title:asc");
    expect(window.location.hash).toBe("#top");
    expect(rowIds(container)).toEqual(["m-alpha"]);

    // Simulate reload by unmounting and remounting with the same URL
    await act(async () => root?.unmount());
    root = createRoot(container);
    await act(async () => { root?.render(<Missions />); });
    expect(container.querySelector('[data-radar-status="wait"]')?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Search missions"]')?.value).toBe("alpha");
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Sort missions"]')?.value).toBe("title:asc");
    expect(rowIds(container)).toEqual(["m-alpha"]);

    // Simulate browser back/forward with legacy alias via popstate without triggering another replaceState
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    window.history.replaceState(null, "", "/missions?view=compact&status=completed&sort=title:asc#top");
    replaceSpy.mockClear();
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-radar-status="done"]')?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Search missions"]')?.value).toBe("");
    expect(rowIds(container)).toEqual(["m-done"]);

    window.history.replaceState(null, "", "/missions?view=compact&status=all&sort=title:asc#top");
    replaceSpy.mockClear();
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-radar-status="all"]')?.getAttribute("aria-selected")).toBe("true");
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

  it("keeps Warm Paper tokens (0 slate-*, 0 raw hex) on MissionFleetRadar & LayoutChrome and Layout bottom clearance", () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const radarSrc = readFileSync(path.resolve(testDir, "../components/missions/MissionFleetRadar.tsx"), "utf8");
    const layoutSrc = readFileSync(path.resolve(testDir, "../components/Layout.tsx"), "utf8");
    const chromeSrc = readFileSync(path.resolve(testDir, "../components/LayoutChrome.tsx"), "utf8");
    expect(radarSrc).not.toMatch(/\bslate-\d+/);
    expect(radarSrc).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
    expect(layoutSrc).toMatch(/<main\b[\s\S]*?\b(?:md:)?pb-(?:16|20)\b/);
    expect(chromeSrc).toContain("bottom-[max(0.75rem,env(safe-area-inset-bottom))]");
    expect(chromeSrc).not.toMatch(/\bslate-\d+/);
    expect(chromeSrc).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
  });
});
