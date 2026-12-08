// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperwork/shared";
import { StatusIcon } from "../components/StatusIcon";
import { PriorityIcon } from "../components/PriorityIcon";
import { IssuesList } from "../components/IssuesList";
import { EMPTY_ISSUES_FILTER_RESET, IssuesActiveFiltersBar, hasActiveIssuesFilters } from "../components/IssuesActiveFiltersBar";
import { defaultViewState, type IssueViewState } from "../components/issuesListView";
import { queryKeys } from "../lib/queryKeys";

const mocks = vi.hoisted(() => ({ session: vi.fn(), labels: vi.fn(), list: vi.fn(), newIssue: vi.fn() }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: null }),
}));
vi.mock("../context/DialogContext", () => ({ useDialog: () => ({ openNewIssue: mocks.newIssue }) }));
vi.mock("../api/auth", () => ({ authApi: { getSession: mocks.session } }));
vi.mock("../api/issues", () => ({ issuesApi: { list: mocks.list, listLabels: mocks.labels } }));

const sampleIssue: Issue = {
  id: "issue-1", companyId: "company-1", identifier: "WRK-1", issueNumber: 1,
  title: "Polish work list ergonomics", status: "todo", priority: "medium", description: null,
  projectId: "proj-1", projectWorkspaceId: null, goalId: null, parentId: null,
  assigneeAgentId: "agent-1", assigneeUserId: null, checkoutRunId: null, executionRunId: null,
  executionAgentNameKey: null, executionLockedAt: null, createdByAgentId: null, createdByUserId: null,
  requestDepth: 0, billingCode: null, assigneeAdapterOverrides: null, executionWorkspaceId: null,
  executionWorkspacePreference: null, executionWorkspaceSettings: null,
  startedAt: null, completedAt: null, cancelledAt: null, hiddenAt: null,
  createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
};

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

function LocationProbe() {
  return <output data-current-path={useLocation().pathname} />;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  localStorage.clear();
  mocks.session.mockResolvedValue({ user: { id: "user-1" } });
  mocks.labels.mockResolvedValue([{ id: "label-1", name: "UX", color: "blue" }]);
  mocks.list.mockResolvedValue([sampleIssue]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
  client.setQueryData(queryKeys.issues.labels("company-1"), [{ id: "label-1", name: "UX", color: "blue" }]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
});

async function renderNode(element: ReactElement) {
  await act(async () => root.render(element));
}

async function renderInApp(element: ReactElement) {
  await renderNode(<QueryClientProvider client={client}><MemoryRouter>{element}<LocationProbe /></MemoryRouter></QueryClientProvider>);
}

describe("StatusIcon and PriorityIcon keyboard accessibility", () => {
  it("renders native <button type='button'> with aria-label when interactive and <span> when read-only", async () => {
    await renderNode(
      <div>
        <div data-testid="ro">
          <StatusIcon status="todo" />
          <PriorityIcon priority="high" />
        </div>
        <div data-testid="rw">
          <StatusIcon status="todo" onChange={vi.fn()} />
          <PriorityIcon priority="high" onChange={vi.fn()} />
        </div>
      </div>,
    );

    const ro = host.querySelector('[data-testid="ro"]')!;
    expect(ro.querySelectorAll("button")).toHaveLength(0);
    expect(ro.querySelectorAll("span").length).toBeGreaterThanOrEqual(2);

    const rwButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="rw"] button'));
    expect(rwButtons).toHaveLength(2);
    for (const btn of rwButtons) {
      expect(btn.getAttribute("type")).toBe("button");
      expect(btn.getAttribute("aria-label")?.trim()).toBeTruthy();
    }
  });

  it.each([
    {
      name: "StatusIcon",
      node: (onChange: (value: string) => void) => <StatusIcon status="todo" onChange={onChange} />,
      ariaLabel: "Change status: 대기",
      optionText: "진행 중",
      expectedValue: "in_progress",
    },
    {
      name: "PriorityIcon",
      node: (onChange: (value: string) => void) => <PriorityIcon priority="medium" onChange={onChange} />,
      ariaLabel: "Change priority: Medium",
      optionText: "High",
      expectedValue: "high",
    },
  ])("prevents anchor default navigation and toggles Radix Popover cleanly for $name inside <a href>", async ({ node, ariaLabel, optionText, expectedValue }) => {
    const onLinkClick = vi.fn();
    const onChange = vi.fn();
    await renderNode(<a href="/issues/1" onClick={onLinkClick}>{node(onChange)}</a>);

    const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`)!;
    const openEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { trigger.dispatchEvent(openEvent); });
    expect(openEvent.defaultPrevented).toBe(true);
    expect(onLinkClick).not.toHaveBeenCalled();
    expect(document.querySelector('[data-slot="popover-content"]')?.textContent).toContain(optionText);

    const closeEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { trigger.dispatchEvent(closeEvent); });
    expect(closeEvent.defaultPrevented).toBe(true);
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const reopenEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { trigger.dispatchEvent(reopenEvent); });
    expect(reopenEvent.defaultPrevented).toBe(true);
    const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button'))
      .find((btn) => btn.textContent?.trim() === optionText);
    expect(option).toBeDefined();
    await act(async () => { option!.click(); });
    expect(onChange).toHaveBeenCalledWith(expectedValue);
    expect(onLinkClick).not.toHaveBeenCalled();
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
  });
});

describe("IssuesActiveFiltersBar", () => {
  it("renders removable chips for all 5 filter kinds and resets everything including projects on Clear all", async () => {
    const onUpdateView = vi.fn();
    const state: IssueViewState = {
      ...defaultViewState,
      statuses: ["todo"], priorities: ["high"], assignees: ["agent-1"], labels: ["label-1"], projects: ["proj-1"],
    };
    expect(hasActiveIssuesFilters(state)).toBe(true);
    expect(hasActiveIssuesFilters(defaultViewState)).toBe(false);

    await renderNode(
      <IssuesActiveFiltersBar
        viewState={state}
        onUpdateView={onUpdateView}
        agentNameById={new Map([["agent-1", "Designer"]])}
        labels={[{ id: "label-1", name: "UX" }]}
        projects={[{ id: "proj-1", name: "Core App" }]}
      />,
    );

    const statusChip = host.querySelector<HTMLButtonElement>('button[aria-label="Remove status 대기 filter"]');
    const priorityChip = host.querySelector<HTMLButtonElement>('button[aria-label="Remove priority High filter"]');
    const assigneeChip = host.querySelector<HTMLButtonElement>('button[aria-label="Remove assignee Designer filter"]');
    const labelChip = host.querySelector<HTMLButtonElement>('button[aria-label="Remove label UX filter"]');
    const projectChip = host.querySelector<HTMLButtonElement>('button[aria-label="Remove work context Core App filter"]');
    expect(statusChip && priorityChip && assigneeChip && labelChip && projectChip).toBeTruthy();

    await act(async () => projectChip!.click());
    expect(onUpdateView).toHaveBeenCalledWith({ projects: [] });

    const clearAll = host.querySelector<HTMLButtonElement>('button[aria-label="Clear all filters"]')!;
    expect(clearAll.querySelector(":scope > svg.lucide-x")).not.toBeNull();
    await act(async () => clearAll.click());
    expect(onUpdateView).toHaveBeenLastCalledWith(EMPTY_ISSUES_FILTER_RESET);
    expect(EMPTY_ISSUES_FILTER_RESET.projects).toEqual([]);
  });
});

describe("IssuesList search shortcuts, clear button, and inline PriorityIcon editing", () => {
  it("supports / focus shortcut (ignoring other inputs & dialogs), Esc, and Clear search button", async () => {
    const onSearchChange = vi.fn();
    client.setQueryData(queryKeys.issues.search("company-1", "ergonomics", undefined), [sampleIssue]);
    await renderInApp(
      <div>
        <input aria-label="Other field" />
        <IssuesList issues={[sampleIssue]} viewStateKey="r1-search" initialSearch="ergonomics" onSearchChange={onSearchChange} onUpdateIssue={vi.fn()} />
      </div>,
    );

    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Search work"]')!;
    const otherInput = host.querySelector<HTMLInputElement>('input[aria-label="Other field"]')!;
    const clearBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]');
    expect(clearBtn).not.toBeNull();
    expect(host.querySelector('[data-testid="issues-result-count"]')?.textContent).toContain("1 item");

    await act(async () => clearBtn!.click());
    expect(searchInput.value).toBe("");
    expect(onSearchChange).toHaveBeenCalledWith("");

    // "/" ignored while focused inside another input
    otherInput.focus();
    await act(async () => {
      otherInput.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(otherInput);

    // "/" ignored when a dialog is open
    otherInput.blur();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).not.toBe(searchInput);
    dialog.remove();

    // "/" focuses search input when idle, and Escape blurs it
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(searchInput);
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).not.toBe(searchInput);
  });

  it("allows inline PriorityIcon editing on a row without triggering row navigation", async () => {
    const onUpdateIssue = vi.fn();
    await renderInApp(
      <IssuesList issues={[sampleIssue]} viewStateKey="r1-priority" onUpdateIssue={onUpdateIssue} />,
    );

    const priorityTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="Change priority: Medium"]');
    expect(priorityTrigger).not.toBeNull();
    expect(priorityTrigger!.getAttribute("type")).toBe("button");

    await act(async () => priorityTrigger!.click());
    expect(host.querySelector("[data-current-path]")?.getAttribute("data-current-path")).toBe("/");

    const highOption = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "High",
    );
    expect(highOption).toBeDefined();
    await act(async () => highOption!.click());
    expect(onUpdateIssue).toHaveBeenCalledWith("issue-1", { priority: "high" });
    expect(host.querySelector("[data-current-path]")?.getAttribute("data-current-path")).toBe("/");
  });
});
