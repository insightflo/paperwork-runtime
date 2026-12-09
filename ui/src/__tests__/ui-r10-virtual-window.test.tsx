// @vitest-environment jsdom
import { act, useRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperwork/shared";
import type { TranscriptEntry } from "../adapters";
import { computeVirtualWindow, useVirtualWindow, type VirtualScrollAlign } from "../hooks/useVirtualWindow";
import { IssuesList } from "../components/IssuesList";
import { defaultViewState, saveViewState } from "../components/issuesListView";
import { RunTranscriptView } from "../components/transcript/RunTranscriptView";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";

vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "co-1", selectedCompany: null, canWrite: true }) }));
vi.mock("../context/DialogContext", () => ({ useDialog: () => ({ openNewIssue: vi.fn() }) }));
vi.mock("../api/auth", () => ({ authApi: { getSession: vi.fn(async () => ({ user: { id: "u-1" } })) } }));
vi.mock("../api/issues", () => ({ issuesApi: { list: vi.fn(async () => []), listLabels: vi.fn(async () => []) } }));

let host: HTMLDivElement; let root: Root; let client: QueryClient;

function makeIssues(count: number): Issue[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const d = new Date(2026, 0, 1, 0, 0, count - idx);
    return {
      id: `issue-${n}`, companyId: "co-1", identifier: `WRK-${n}`, issueNumber: n,
      title: `Work item ${n}`, status: n % 2 === 0 ? "in_progress" : "todo", priority: "medium", description: null,
      projectId: null, projectWorkspaceId: null, goalId: null, parentId: null, assigneeAgentId: null, assigneeUserId: null,
      checkoutRunId: null, executionRunId: null, executionAgentNameKey: null, executionLockedAt: null,
      createdByAgentId: null, createdByUserId: null, requestDepth: 0, billingCode: null, assigneeAdapterOverrides: null,
      executionWorkspaceId: null, executionWorkspacePreference: null, executionWorkspaceSettings: null,
      startedAt: null, completedAt: null, cancelledAt: null, hiddenAt: null, createdAt: d, updatedAt: d,
    };
  });
}

function makeTranscriptEntries(count: number): TranscriptEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: i % 2 === 0 ? "user" : "assistant",
    ts: `2026-12-09T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
    text: `Transcript block ${i + 1}`,
  }));
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "u-1" } });
  client.setQueryData(queryKeys.issues.labels("co-1"), []);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => { await act(async () => root.unmount()); client.clear(); host.remove(); });

async function renderWrapped(el: ReactElement) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <ThemeProvider><ToastProvider><MemoryRouter>{el}</MemoryRouter></ToastProvider></ThemeProvider>
    </QueryClientProvider>,
  ));
}

describe("useVirtualWindow math, hook & scrollToIndex", () => {
  it("computes overscanned ranges, spacer invariance, clamping, and disabled passthrough", () => {
    expect(computeVirtualWindow({ count: 0, estimateSize: 40, scrollTop: 0, viewportHeight: 400 })).toEqual(
      { startIndex: 0, endIndex: -1, topSpacerPx: 0, bottomSpacerPx: 0, totalHeightPx: 0 },
    );
    expect(computeVirtualWindow({ count: 50, estimateSize: 44, scrollTop: 500, viewportHeight: 440, enabled: false })).toEqual(
      { startIndex: 0, endIndex: 49, topSpacerPx: 0, bottomSpacerPx: 0, totalHeightPx: 2200 },
    );
    const mid = computeVirtualWindow({ count: 500, estimateSize: 44, scrollTop: 4400, viewportHeight: 440, overscan: 5 });
    expect(mid).toEqual({ startIndex: 95, endIndex: 114, topSpacerPx: 4180, bottomSpacerPx: 16940, totalHeightPx: 22000 });
    expect(mid.topSpacerPx + (mid.endIndex - mid.startIndex + 1) * 44 + mid.bottomSpacerPx).toBe(mid.totalHeightPx);
    const end = computeVirtualWindow({ count: 500, estimateSize: 44, scrollTop: 999999, viewportHeight: 440, overscan: 5 });
    expect(end).toMatchObject({ startIndex: 485, endIndex: 499, bottomSpacerPx: 0 });
  });

  it("caps rendered DOM nodes on 500 rows and jumps via scrollToIndex without ResizeObserver", async () => {
    let api: ((idx: number, align?: VirtualScrollAlign) => void) | null = null;
    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      const win = useVirtualWindow({ count: 500, estimateSize: 40, overscan: 4, scrollContainerRef: ref, fallbackViewportHeight: 400 });
      api = win.scrollToIndex;
      return (
        <div ref={ref} data-testid="scroller" className="overflow-y-auto">
          {win.topSpacerPx > 0 && <div data-spacer="top" style={{ height: win.topSpacerPx }} />}
          {Array.from({ length: win.endIndex - win.startIndex + 1 }, (_, o) => (
            <div key={win.startIndex + o} data-row-index={win.startIndex + o}>Row {win.startIndex + o}</div>
          ))}
          {win.bottomSpacerPx > 0 && <div data-spacer="bottom" style={{ height: win.bottomSpacerPx }} />}
        </div>
      );
    }
    await act(async () => root.render(<Harness />));
    expect(host.querySelectorAll("[data-row-index]").length).toBeLessThan(25);
    expect(host.querySelector('[data-row-index="0"]')).not.toBeNull();
    await act(async () => api?.(250, "start"));
    expect(host.querySelector('[data-row-index="250"]')).not.toBeNull();
    expect(host.querySelector('[data-row-index="0"]')).toBeNull();
    await act(async () => api?.(499, "end"));
    expect(host.querySelector('[data-row-index="499"]')).not.toBeNull();
    expect(host.querySelector('[data-spacer="bottom"]')).toBeNull();
  });
});

describe("IssuesList & RunTranscriptView virtualization", () => {
  it("passes through <=80 rows untouched and virtualizes 500-row flat IssuesList with j/k and bulk selection", async () => {
    await renderWrapped(<IssuesList issues={makeIssues(40)} viewStateKey="r10-small" onUpdateIssue={vi.fn()} />);
    expect(host.querySelector('[data-virtualized="true"]')).toBeNull();
    expect(host.querySelectorAll('a[href*="/issues/"]').length).toBe(40);

    saveViewState("r10-big:co-1", { ...defaultViewState, groupBy: "none" });
    await renderWrapped(<IssuesList issues={makeIssues(500)} viewStateKey="r10-big" onUpdateIssue={vi.fn()} />);
    expect(host.querySelector('[data-virtualized="true"]')).not.toBeNull();
    const initialRows = host.querySelectorAll('a[href*="/issues/"]');
    expect(initialRows.length).toBeGreaterThan(5);
    expect(initialRows.length).toBeLessThan(60);

    await act(async () => host.querySelector<HTMLButtonElement>('button[role="checkbox"][aria-label="Select work item WRK-1"]')!.click());
    expect(host.querySelector('[role="region"][aria-label="Bulk actions"]')?.textContent).toContain("1 selected");

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true })); });
    expect(host.querySelector('a[href="/issues/WRK-500"][data-pw-selected="true"]')).not.toBeNull();

    saveViewState("r10-grouped:co-1", { ...defaultViewState, groupBy: "status" });
    await renderWrapped(<IssuesList issues={makeIssues(90)} viewStateKey="r10-grouped" onUpdateIssue={vi.fn()} />);
    expect(host.querySelector('[data-virtualized="true"]')).toBeNull();
    expect(host.querySelector(".sticky.top-0.z-10")).not.toBeNull();
  });

  it("passes through <=120 blocks and virtualizes 500-block RunTranscriptView with jump-to-latest", async () => {
    await renderWrapped(<RunTranscriptView entries={makeTranscriptEntries(20)} />);
    expect(host.querySelector('[data-virtualized="true"]')).toBeNull();
    expect(host.textContent).toContain("Transcript block 20");
    expect(host.querySelector('button[aria-label="Jump to latest"]')).toBeNull();

    await renderWrapped(<div className="max-h-[38rem] overflow-y-auto"><RunTranscriptView entries={makeTranscriptEntries(500)} /></div>);
    expect(host.querySelector('[data-virtualized="true"]')).not.toBeNull();
    expect(host.textContent).toContain("Transcript block 1");
    expect(host.textContent).not.toContain("Transcript block 500");

    const jumpBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Jump to latest"]')!;
    expect(jumpBtn.type).toBe("button");
    await act(async () => jumpBtn.click());
    expect(host.textContent).toContain("Transcript block 500");
    expect(host.querySelector('button[aria-label="Jump to latest"]')).toBeNull();
  });
});
