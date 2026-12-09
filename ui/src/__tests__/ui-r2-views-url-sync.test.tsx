// @vitest-environment jsdom
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultViewState } from "../components/issuesListView";
import { IssuesActiveFiltersBar } from "../components/IssuesActiveFiltersBar";
import { queryKeys } from "../lib/queryKeys";
import {
  hasIssuesUrlParams,
  parseIssuesUrlParams,
  serializeIssuesUrlParams,
  type IssuesSyncableViewState,
} from "../lib/issues-url-sync";
import { loadSavedIssueViews, savedViewsStorageKey } from "../lib/issues-saved-views";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  window.history.replaceState(null, "", "/issues");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState(null, "", "/issues");
});

async function renderNode(element: ReactElement) {
  await act(async () => root.render(element));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (btn) => btn.textContent?.trim() === text,
  );
}

function StatefulHarness({
  initialState = defaultViewState,
  companyId,
  currentUserId,
  onUpdateSpy,
}: {
  initialState?: IssuesSyncableViewState;
  companyId?: string | null;
  currentUserId?: string | null;
  onUpdateSpy?: (patch: Partial<IssuesSyncableViewState>) => void;
}) {
  const [state, setState] = useState<IssuesSyncableViewState>(initialState);
  return (
    <div>
      <output data-testid="state-json">{JSON.stringify(state)}</output>
      <button
        type="button"
        data-testid="set-compact-board"
        onClick={() => setState((prev) => ({ ...prev, sortField: "priority", sortDir: "asc", groupBy: "status", viewMode: "board", density: "compact" }))}
      >
        Switch view
      </button>
      <IssuesActiveFiltersBar
        viewState={state}
        onUpdateView={(patch) => {
          onUpdateSpy?.(patch);
          setState((prev) => ({ ...prev, ...patch }));
        }}
        agentNameById={new Map([["agent-1", "Builder"]])}
        labels={[{ id: "lbl-1", name: "Bug" }]}
        projects={[{ id: "proj-1", name: "Core" }]}
        companyId={companyId}
        currentUserId={currentUserId}
      />
    </div>
  );
}

describe("R2-04 issues-url-sync pure serialization and parsing", () => {
  it("omits defaults and preserves unrelated query params", () => {
    const clean = serializeIssuesUrlParams(defaultViewState, "?q=search&tab=2&page=3");
    expect(clean.toString()).toBe("q=search&tab=2&page=3");
    expect(hasIssuesUrlParams("?q=search&tab=2&page=3")).toBe(false);
    expect(hasIssuesUrlParams("")).toBe(false);
  });

  it("round-trips all 10 filter/view params and ignores invalid enum values", () => {
    const state: IssuesSyncableViewState = {
      ...defaultViewState,
      statuses: ["todo", "blocked"],
      priorities: ["critical", "high"],
      assignees: ["__me", "agent-1"],
      labels: ["lbl-1"],
      projects: ["proj-1"],
      sortField: "priority",
      sortDir: "asc",
      groupBy: "assignee",
      viewMode: "board",
      density: "compact",
    };
    const serialized = serializeIssuesUrlParams(state, "?q=ops");
    expect(serialized.get("q")).toBe("ops");
    expect(hasIssuesUrlParams(serialized)).toBe(true);

    const parsed = parseIssuesUrlParams(serialized);
    expect(parsed).toEqual({
      statuses: ["todo", "blocked"],
      priorities: ["critical", "high"],
      assignees: ["__me", "agent-1"],
      labels: ["lbl-1"],
      projects: ["proj-1"],
      sortField: "priority",
      sortDir: "asc",
      groupBy: "assignee",
      viewMode: "board",
      density: "compact",
    });

    const invalid = parseIssuesUrlParams("?status=bogus,blocked&sort=nope&dir=sideways&view=grid&density=tiny");
    expect(invalid.statuses).toEqual(["blocked"]);
    expect(invalid.sortField).toBe(defaultViewState.sortField);
    expect(invalid.sortDir).toBe(defaultViewState.sortDir);
    expect(invalid.viewMode).toBe(defaultViewState.viewMode);
    expect(invalid.density).toBeUndefined();
  });
});

describe("R2-04 bidirectional URL sync inside standalone IssuesActiveFiltersBar", () => {
  it("never overwrites hydrated state on mount when URL has no Work params, then syncs later user changes", async () => {
    window.history.replaceState(null, "", "/issues?q=hello&tab=active");
    const onUpdateSpy = vi.fn();
    const hydrated: IssuesSyncableViewState = { ...defaultViewState, statuses: ["backlog"] };

    await renderNode(<StatefulHarness initialState={hydrated} companyId="company-1" onUpdateSpy={onUpdateSpy} />);
    expect(onUpdateSpy).not.toHaveBeenCalled();
    expect(window.location.search).toBe("?q=hello&tab=active");

    await act(async () => findButtonByText("Blocked")!.click());
    const afterPreset = new URLSearchParams(window.location.search);
    expect(afterPreset.get("q")).toBe("hello");
    expect(afterPreset.get("tab")).toBe("active");
    expect(afterPreset.get("status")).toBe("blocked");

    await act(async () => findButtonByText("Blocked")!.click());
    expect(window.location.search).toBe("?q=hello&tab=active");
  });

  it("hydrates from URL params on mount and responds to popstate back/forward navigation", async () => {
    window.history.replaceState(null, "", "/issues?status=todo,blocked&priority=high&view=board&density=compact&q=keep");
    await renderNode(<StatefulHarness companyId="company-1" />);

    const readState = () => JSON.parse(host.querySelector('[data-testid="state-json"]')!.textContent!) as IssuesSyncableViewState;
    expect(readState().statuses).toEqual(["todo", "blocked"]);
    expect(readState().priorities).toEqual(["high"]);
    expect(readState().viewMode).toBe("board");
    expect(readState().density).toBe("compact");

    // Simulate browser back to single filter
    window.history.replaceState(null, "", "/issues?status=blocked&q=keep");
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(readState().statuses).toEqual(["blocked"]);
    expect(readState().priorities).toEqual([]);
    expect(readState().viewMode).toBe("list");
    expect(readState().density).toBe("comfortable");

    // Simulate browser back to clean URL
    window.history.replaceState(null, "", "/issues?q=keep");
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(readState().statuses).toEqual([]);
  });
});

describe("R2-05 Saved Views & Quick Filter Presets", () => {
  it("shows My Active only when currentUserId is available (including via QueryClient session cache)", async () => {
    await renderNode(<StatefulHarness companyId="company-1" />);
    expect(findButtonByText("My Active")).toBeUndefined();
    expect(findButtonByText("Urgent & High")).toBeDefined();
    expect(findButtonByText("Blocked")).toBeDefined();
    expect(findButtonByText("Unassigned")).toBeDefined();

    const client = new QueryClient();
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-42" } });
    await renderNode(
      <QueryClientProvider client={client}>
        <StatefulHarness companyId="company-1" />
      </QueryClientProvider>,
    );
    const myActive = findButtonByText("My Active");
    expect(myActive).toBeDefined();
    await act(async () => myActive!.click());
    expect(myActive!.getAttribute("aria-pressed")).toBe("true");
    const state = JSON.parse(host.querySelector('[data-testid="state-json"]')!.textContent!) as IssuesSyncableViewState;
    expect(state.assignees).toEqual(["__me"]);
    expect(state.statuses).toEqual(["todo", "in_progress", "blocked"]);
    await act(async () => client.clear());
  });

  it("supports Save View (Enter/Esc + validation), Apply, Rename, Delete, company scoping, and a11y contracts", async () => {
    const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    await renderNode(
      <form onSubmit={onSubmit}>
        <StatefulHarness companyId="company-a" currentUserId="user-1" />
      </form>,
    );

    // Every button has explicit type="button"
    for (const btn of host.querySelectorAll("button")) {
      expect(btn.getAttribute("type")).toBe("button");
    }

    // Apply Urgent & High + custom view/sort/density, then save
    await act(async () => findButtonByText("Urgent & High")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="set-compact-board"]')!.click());

    await act(async () => findButtonByText("Save View")!.click());
    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Saved view name"]')!;
    expect(nameInput).not.toBeNull();

    // Empty name validation shows inline alert
    await act(async () => {
      nameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("required");
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");

    // Escape closes inline form cleanly
    await act(async () => {
      nameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('input[aria-label="Saved view name"]')).toBeNull();

    // Reopen and save "Triage Board" via Enter
    await act(async () => findButtonByText("Save View")!.click());
    const input2 = host.querySelector<HTMLInputElement>('input[aria-label="Saved view name"]')!;
    await act(async () => { setInputValue(input2, "Triage Board"); });
    await act(async () => {
      input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    expect(localStorage.getItem(savedViewsStorageKey("company-a"))).toContain("Triage Board");
    expect(loadSavedIssueViews("company-b")).toEqual([]);
    expect(findButtonByText("Triage Board")?.getAttribute("aria-pressed")).toBe("true");

    // Switch away to Unassigned, then re-apply saved view
    await act(async () => findButtonByText("Unassigned")!.click());
    expect(findButtonByText("Triage Board")?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => findButtonByText("Triage Board")!.click());
    expect(findButtonByText("Triage Board")?.getAttribute("aria-pressed")).toBe("true");
    const restored = JSON.parse(host.querySelector('[data-testid="state-json"]')!.textContent!) as IssuesSyncableViewState;
    expect(restored.priorities).toEqual(["critical", "high"]);
    expect(restored.viewMode).toBe("board");
    expect(restored.density).toBe("compact");

    // Rename saved view
    const renameBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Rename saved view Triage Board"]')!;
    await act(async () => renameBtn.click());
    const renameInput = host.querySelector<HTMLInputElement>('input[aria-label="Rename saved view Triage Board"]')!;
    await act(async () => { setInputValue(renameInput, "Critical Board"); });
    await act(async () => {
      renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(findButtonByText("Critical Board")).toBeDefined();

    // Delete saved view
    const deleteBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Delete saved view Critical Board"]')!;
    await act(async () => deleteBtn.click());
    expect(findButtonByText("Critical Board")).toBeUndefined();
    expect(loadSavedIssueViews("company-a")).toEqual([]);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("falls back gracefully when companyId is absent", async () => {
    await renderNode(<StatefulHarness />);
    await act(async () => findButtonByText("Save View")!.click());
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Saved view name"]')!;
    await act(async () => { setInputValue(input, "Default Scope"); });
    await act(async () => findButtonByText("Save")!.click());
    expect(localStorage.getItem(savedViewsStorageKey(null))).toContain("Default Scope");
  });
});
