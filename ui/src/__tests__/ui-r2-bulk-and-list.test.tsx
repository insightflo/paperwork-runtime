// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperwork/shared";
import { IssuesList } from "../components/IssuesList";
import { IssuesBulkActionBar } from "../components/IssuesBulkActionBar";
import { getViewState, saveViewState, defaultViewState } from "../components/issuesListView";
import { ToastProvider, useToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  labels: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  newIssue: vi.fn(),
  canWrite: true,
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: null, canWrite: mocks.canWrite }),
}));
vi.mock("../context/DialogContext", () => ({ useDialog: () => ({ openNewIssue: mocks.newIssue }) }));
vi.mock("../api/auth", () => ({ authApi: { getSession: mocks.session } }));
vi.mock("../api/issues", () => ({
  issuesApi: { list: mocks.list, listLabels: mocks.labels, update: mocks.update },
}));

function makeIssue(index: number, overrides: Partial<Issue> = {}): Issue {
  return {
    id: `issue-${index}`, companyId: "company-1", identifier: `WRK-${index}`, issueNumber: index,
    title: `Work item ${index}`, status: "todo", priority: "medium", description: null,
    projectId: null, projectWorkspaceId: null, goalId: null, parentId: null,
    assigneeAgentId: null, assigneeUserId: null, checkoutRunId: null, executionRunId: null,
    executionAgentNameKey: null, executionLockedAt: null, createdByAgentId: null, createdByUserId: null,
    requestDepth: 0, billingCode: null, assigneeAdapterOverrides: null, executionWorkspaceId: null,
    executionWorkspacePreference: null, executionWorkspaceSettings: null,
    startedAt: null, completedAt: null, cancelledAt: null, hiddenAt: null,
    createdAt: new Date(`2026-01-0${index}`), updatedAt: new Date(`2026-01-0${index}`),
    ...overrides,
  };
}

const sampleIssues: Issue[] = [
  makeIssue(1, { status: "todo", priority: "high" }),
  makeIssue(2, { status: "todo", priority: "medium" }),
  makeIssue(3, { status: "in_progress", priority: "critical" }),
  makeIssue(4, { status: "in_progress", priority: "low" }),
];

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

function LocationProbe() {
  return <output data-current-path={useLocation().pathname} />;
}

function ToastProbe() {
  const { toasts } = useToast();
  return <output data-testid="toast-probe">{toasts.map((t) => `${t.tone}:${t.title}`).join("|")}</output>;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  localStorage.clear();
  mocks.canWrite = true;
  mocks.session.mockResolvedValue({ user: { id: "user-1" } });
  mocks.labels.mockResolvedValue([]);
  mocks.list.mockResolvedValue(sampleIssues);
  mocks.update.mockResolvedValue(sampleIssues[0]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
  client.setQueryData(queryKeys.issues.labels("company-1"), []);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
});

async function renderApp(element: ReactElement) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter>
          {element}
          <LocationProbe />
          <ToastProbe />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  ));
}

async function click(el: Element | null, init: MouseEventInit = {}) {
  if (!el) throw new Error("Element not found");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  });
}

function checkbox(label: string): HTMLButtonElement {
  const el = host.querySelector<HTMLButtonElement>(`button[role="checkbox"][aria-label="${label}"]`);
  expect(el, label).not.toBeNull();
  return el!;
}

describe("R2-02: Bulk Multi-Select, Shift+Click, Group Select-All & Esc", () => {
  it("selects rows without navigating, supports Shift+Click range select, and clears on Esc", async () => {
    saveViewState("r2-bulk:company-1", { ...defaultViewState, sortField: "created", sortDir: "asc" });
    await renderApp(<IssuesList issues={sampleIssues} viewStateKey="r2-bulk" onUpdateIssue={vi.fn()} />);

    await click(checkbox("Select work item WRK-1"));
    expect(host.querySelector("[data-current-path]")?.getAttribute("data-current-path")).toBe("/");
    expect(checkbox("Select work item WRK-1").getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector('[role="region"][aria-label="Bulk actions"]')?.textContent).toContain("1 selected");

    await click(checkbox("Select work item WRK-4"), { shiftKey: true });
    for (const id of ["WRK-1", "WRK-2", "WRK-3", "WRK-4"]) {
      expect(checkbox(`Select work item ${id}`).getAttribute("aria-checked")).toBe("true");
    }
    expect(host.querySelector('[role="region"][aria-label="Bulk actions"]')?.textContent).toContain("4 selected");

    // Esc ignored while an open dialog is present
    const dialog = Object.assign(document.createElement("div"), { role: "dialog" });
    dialog.setAttribute("data-state", "open");
    document.body.append(dialog);
    await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(host.querySelector('[role="region"][aria-label="Bulk actions"]')).not.toBeNull();
    dialog.remove();

    // P1-2: Esc #1 clears bulk selection on document with defaultPrevented; Esc #2 reaches window
    const onWindowEsc = vi.fn();
    const winEsc = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) onWindowEsc(); };
    const dispatchEsc = async () => {
      const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => { document.body.dispatchEvent(ev); });
      return ev;
    };
    window.addEventListener("keydown", winEsc);
    try {
      expect((await dispatchEsc()).defaultPrevented).toBe(true);
      expect(host.querySelector('[role="region"][aria-label="Bulk actions"]')).toBeNull();
      expect(onWindowEsc).not.toHaveBeenCalled();
      expect((await dispatchEsc()).defaultPrevented).toBe(false);
      expect(onWindowEsc).toHaveBeenCalledTimes(1);
    } finally { window.removeEventListener("keydown", winEsc); }
  });

  it("supports per-group Select-All tri-state without collapsing group and hides selection for read-only users", async () => {
    saveViewState("r2-grp:company-1", { ...defaultViewState, groupBy: "status" });
    await renderApp(<IssuesList issues={sampleIssues} viewStateKey="r2-grp" onUpdateIssue={vi.fn()} />);

    const groupCheck = checkbox("Select all in Todo");
    expect(groupCheck.getAttribute("aria-checked")).toBe("false");

    await click(checkbox("Select work item WRK-1"));
    expect(groupCheck.getAttribute("aria-checked")).toBe("mixed");

    await click(groupCheck);
    expect(groupCheck.getAttribute("aria-checked")).toBe("true");
    expect(checkbox("Select work item WRK-2").getAttribute("aria-checked")).toBe("true");
    // Group remained open (rows still rendered)
    expect(host.querySelectorAll('a[href^="/issues/WRK-"]').length).toBe(4);

    await click(groupCheck);
    expect(groupCheck.getAttribute("aria-checked")).toBe("false");

    // Read-only mode hides checkboxes
    mocks.canWrite = false;
    await renderApp(<IssuesList issues={sampleIssues} viewStateKey="r2-grp" onUpdateIssue={vi.fn()} />);
    expect(host.querySelectorAll('button[role="checkbox"]').length).toBe(0);
  });
});

describe("R2-03: Floating Bulk Action Bar & Extracted IssueAssigneePicker", () => {
  it("executes bulk status update, invalidates query cache once, and reports success/partial failure via toast", async () => {
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    await renderApp(
      <IssuesList
        issues={sampleIssues}
        agents={[{ id: "agent-1", name: "Architect" }]}
        viewStateKey="r2-actions"
        onUpdateIssue={vi.fn()}
      />,
    );

    // Extracted IssueAssigneePicker preserves trigger contract
    expect(host.querySelector('button[data-pw-assignee-trigger="true"]')).not.toBeNull();

    await click(checkbox("Select work item WRK-1"));
    await click(checkbox("Select work item WRK-2"));

    await click(host.querySelector('button[aria-label="Bulk change status"]'));
    const doneBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button'))
      .find((b) => b.textContent?.trim() === "완료");
    expect(doneBtn).toBeDefined();
    await click(doneBtn!);

    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(mocks.update).toHaveBeenCalledWith("issue-1", { status: "done" });
    expect(mocks.update).toHaveBeenCalledWith("issue-2", { status: "done" });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="toast-probe"]')?.textContent).toContain("success:Updated 2 work items");
    expect(host.querySelector('[role="region"][aria-label="Bulk actions"]')).toBeNull();

    // Partial failure keeps bar visible with inline alert + warn toast
    mocks.update.mockReset();
    mocks.update.mockResolvedValueOnce(sampleIssues[0]).mockRejectedValueOnce(new Error("boom"));
    await click(checkbox("Select work item WRK-1"));
    await click(checkbox("Select work item WRK-2"));
    await click(host.querySelector('button[aria-label="Bulk change priority"]'));
    const highBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button'))
      .find((b) => b.textContent?.trim() === "High");
    await click(highBtn!);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Updated 1, 1 failed");
    expect(host.querySelector('[data-testid="toast-probe"]')?.textContent).toContain("warn:Updated 1, 1 failed");

    // Bulk assignee works and clears selection on success
    mocks.update.mockReset();
    mocks.update.mockResolvedValue(sampleIssues[0]);
    await click(host.querySelector('button[aria-label="Bulk assign"]'));
    const agentBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button'))
      .find((b) => b.textContent?.includes("Architect"));
    await click(agentBtn!);
    expect(mocks.update).toHaveBeenCalledWith("issue-1", { assigneeAgentId: "agent-1", assigneeUserId: null });
    expect(mocks.update).toHaveBeenCalledWith("issue-2", { assigneeAgentId: "agent-1", assigneeUserId: null });
  });

  it("renders IssuesBulkActionBar safely without QueryClientProvider or ToastProvider", async () => {
    await act(async () => root.render(
      <IssuesBulkActionBar selectedIds={new Set(["issue-1"])} companyId="company-1" onClear={vi.fn()} />,
    ));
    expect(host.querySelector('[role="region"][aria-label="Bulk actions"]')?.textContent).toContain("1 selected");
  });
});

describe("R2-07 & R2-08: Sticky Headers, Collapse/Expand All, Density & Lazy KanbanBoard", () => {
  it("uses overflow-clip + sticky headers with live counts, toggles Collapse/Expand All, and persists density", async () => {
    saveViewState("r2-view:company-1", { ...defaultViewState, groupBy: "status" });
    await renderApp(<IssuesList issues={sampleIssues} viewStateKey="r2-view" onUpdateIssue={vi.fn()} />);

    const collapsibles = Array.from(host.querySelectorAll<HTMLElement>('[data-slot="collapsible"]'));
    expect(collapsibles.length).toBe(2);
    for (const c of collapsibles) {
      expect(c.className).toContain("overflow-clip");
      expect(c.className).not.toContain("overflow-hidden");
    }
    const counts = Array.from(host.querySelectorAll('[data-testid="group-item-count"]')).map((n) => n.textContent);
    expect(counts).toEqual(["2", "2"]);
    expect(host.querySelector(".sticky.top-0.z-10")).not.toBeNull();

    // Collapse all -> Expand all
    const collapseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Collapse all groups"]')!;
    expect(collapseBtn).not.toBeNull();
    await click(collapseBtn);
    expect(host.querySelector('button[aria-label="Expand all groups"]')).not.toBeNull();
    expect(getViewState("r2-view:company-1").collapsedGroups).toEqual(["in_progress", "todo"]);

    await click(host.querySelector('button[aria-label="Expand all groups"]'));
    expect(host.querySelector('button[aria-label="Collapse all groups"]')).not.toBeNull();
    expect(getViewState("r2-view:company-1").collapsedGroups).toEqual([]);

    // Density toggle
    const rootEl = host.querySelector<HTMLElement>("[data-density]")!;
    expect(rootEl.getAttribute("data-density")).toBe("comfortable");
    const densityBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Switch to compact density"]')!;
    expect(densityBtn.getAttribute("aria-pressed")).toBe("false");
    await click(densityBtn);
    expect(rootEl.getAttribute("data-density")).toBe("compact");
    expect(getViewState("r2-view:company-1").density).toBe("compact");

    // Backward-compatible legacy state without density defaults to comfortable
    localStorage.setItem("paperwork:legacy-no-density", JSON.stringify({ groupBy: "status" }));
    expect(getViewState("legacy-no-density").density).toBe("comfortable");
  });

  it("lazy-loads KanbanBoard inside Suspense and forwards projectId to column Quick-Add", async () => {
    await renderApp(<IssuesList issues={sampleIssues} projectId="proj-99" viewStateKey="r2-board" onUpdateIssue={vi.fn()} />);
    await click(host.querySelector('button[aria-label="Board view"]'));
    expect(host.querySelector('button[aria-label="Board view"]')?.getAttribute("aria-pressed")).toBe("true");
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
      expect(host.textContent).toContain("Work item 1");
    }, { timeout: 5000 });
    await click(host.querySelector('[data-kanban-column="todo"] button[aria-label^="New Work Item in "]'));
    expect(mocks.newIssue).toHaveBeenCalledWith({ status: "todo", projectId: "proj-99" });
  });
});
