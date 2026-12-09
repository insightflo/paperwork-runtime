// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperwork/shared";
import { KanbanBoard } from "../components/KanbanBoard";
import {
  IN_PROGRESS_WIP_SOFT_CAP,
  isColumnAttentionState,
} from "../components/KanbanColumnCard";

const mocks = vi.hoisted(() => ({
  companyMode: "writable" as "writable" | "readonly" | "missing" | "partial",
  dialogMode: "present" as "present" | "missing",
  openNewIssue: vi.fn(),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => {
    if (mocks.companyMode === "missing") {
      throw new Error("useCompany must be used within CompanyProvider");
    }
    if (mocks.companyMode === "partial") {
      return { selectedCompanyId: "company-1", selectedCompany: null };
    }
    return {
      selectedCompanyId: "company-1",
      selectedCompany: null,
      canWrite: mocks.companyMode === "writable",
    };
  },
}));

vi.mock("../context/DialogContext", () => ({
  useOptionalDialog: () =>
    mocks.dialogMode === "present"
      ? { openNewIssue: mocks.openNewIssue }
      : null,
}));

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    companyId: "company-1",
    identifier: "WRK-1",
    issueNumber: 1,
    title: "Polish Kanban ergonomics",
    status: "todo",
    priority: "medium",
    description: null,
    projectId: "proj-1",
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: null,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

function LocationProbe() {
  return <output data-current-path={useLocation().pathname} />;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  mocks.companyMode = "writable";
  mocks.dialogMode = "present";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function renderInRouter(element: ReactElement) {
  await act(async () => {
    root.render(
      <MemoryRouter>
        {element}
        <LocationProbe />
      </MemoryRouter>,
    );
  });
}

describe("R2-01 App.tsx lazy auth/claim/invite routes", () => {
  it("lazy-loads AuthPage, BoardClaimPage, CliAuthPage, and InviteLandingPage via lazyRoute", () => {
    const appSource = readFileSync(path.resolve(__dirname, "../App.tsx"), "utf8");
    for (const [symbol, modulePath, routePath] of [
      ["AuthPage", "./pages/Auth", "auth"],
      ["BoardClaimPage", "./pages/BoardClaim", "board-claim/:token"],
      ["CliAuthPage", "./pages/CliAuth", "cli-auth/:id"],
      ["InviteLandingPage", "./pages/InviteLanding", "invite/:token"],
    ] as const) {
      expect(appSource).not.toMatch(new RegExp(`import\\s*\\{\\s*${symbol}\\s*\\}\\s*from`));
      expect(appSource).toContain(`const ${symbol} = lazy(async () => ({ default: (await import("${modulePath}")).${symbol} }));`);
      expect(appSource).toContain(`<Route path="${routePath}" element={lazyRoute(<${symbol} />)} />`);
    }
  });
});

describe("R2-09 KanbanBoard column ergonomics", () => {
  it("renders tabular counts, WIP/blocked attention badges, empty drop cues, scroll snap, and quick-add buttons", async () => {
    const issues = [
      ...Array.from({ length: IN_PROGRESS_WIP_SOFT_CAP }, (_, i) =>
        makeIssue({ id: `ip-${i}`, identifier: `WRK-${i + 1}`, status: "in_progress", title: `Active ${i + 1}` }),
      ),
      makeIssue({ id: "blk-1", identifier: "WRK-99", status: "blocked", title: "Waiting on approval" }),
    ];

    expect(isColumnAttentionState("in_progress", IN_PROGRESS_WIP_SOFT_CAP - 1)).toBe(false);
    expect(isColumnAttentionState("in_progress", IN_PROGRESS_WIP_SOFT_CAP)).toBe(true);
    expect(isColumnAttentionState("blocked", 0)).toBe(false);
    expect(isColumnAttentionState("blocked", 1)).toBe(true);

    await renderInRouter(
      <KanbanBoard
        issues={issues}
        agents={[{ id: "agent-1", name: "Builder" }]}
        projectId="proj-42"
        onUpdateIssue={vi.fn()}
      />,
    );

    const region = host.querySelector<HTMLElement>('[role="region"][aria-label="Kanban board"]');
    expect(region?.className).toContain("snap-x");
    expect(region?.className).toContain("snap-mandatory");
    expect(region?.className).toContain("md:snap-none");

    const ipBadge = host.querySelector<HTMLElement>('[data-kanban-count="in_progress"]');
    const blkBadge = host.querySelector<HTMLElement>('[data-kanban-count="blocked"]');
    const todoBadge = host.querySelector<HTMLElement>('[data-kanban-count="todo"]');
    expect(ipBadge?.className).toContain("tabular-nums");
    expect(ipBadge?.getAttribute("data-attention")).toBe("true");
    expect(blkBadge?.getAttribute("data-attention")).toBe("true");
    expect(todoBadge?.getAttribute("data-attention")).toBeNull();

    // Empty column renders dashed drop cue
    const emptyTodo = host.querySelector<HTMLElement>('[data-kanban-empty="todo"]');
    expect(emptyTodo).not.toBeNull();
    expect(emptyTodo?.className).toContain("border-dashed");

    // Per-column quick-add button invokes openNewIssue with column status + projectId
    const quickAdd = host.querySelector<HTMLButtonElement>('button[aria-label="New Work Item in 대기"]');
    expect(quickAdd).not.toBeNull();
    expect(quickAdd?.getAttribute("type")).toBe("button");
    await act(async () => quickAdd!.click());
    expect(mocks.openNewIssue).toHaveBeenCalledWith({ status: "todo", projectId: "proj-42" });
  });

  it("uses zero raw hex literals in KanbanBoard and KanbanColumnCard", () => {
    for (const file of ["../components/KanbanBoard.tsx", "../components/KanbanColumnCard.tsx"]) {
      const src = readFileSync(path.resolve(__dirname, file), "utf8");
      expect(src.match(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/g)).toBeNull();
    }
  });
});

describe("R2-10 KanbanBoard keyboard a11y, inline edit, and read-only guard", () => {
  it("supports inline status move and priority edits without navigating or starting drag", async () => {
    const onUpdateIssue = vi.fn();
    await renderInRouter(
      <KanbanBoard
        issues={[makeIssue({ id: "issue-1", status: "todo", priority: "medium" })]}
        agents={[{ id: "agent-1", name: "Builder" }]}
        onUpdateIssue={onUpdateIssue}
      />,
    );

    const card = host.querySelector<HTMLElement>('[data-kanban-card="issue-1"]')!;
    expect(card.getAttribute("role")).toBe("button");
    expect(card.getAttribute("aria-roledescription")).toBe("sortable");
    expect(card.getAttribute("tabindex")).toBe("0");

    // Inline status move via StatusIcon Popover
    const statusTrigger = card.querySelector<HTMLButtonElement>('button[aria-label="Change status: 대기"]')!;
    expect(statusTrigger.getAttribute("type")).toBe("button");
    const statusClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { statusTrigger.dispatchEvent(statusClick); });
    expect(statusClick.defaultPrevented).toBe(true);
    expect(host.querySelector("[data-current-path]")?.getAttribute("data-current-path")).toBe("/");

    const inProgressOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button'))
      .find((btn) => btn.textContent?.trim() === "진행 중");
    expect(inProgressOpt).toBeDefined();
    await act(async () => inProgressOpt!.click());
    expect(onUpdateIssue).toHaveBeenCalledWith("issue-1", { status: "in_progress" });
    expect(host.querySelector("[data-current-path]")?.getAttribute("data-current-path")).toBe("/");

    // Flush Radix FocusScope onUnmountAutoFocus macrotask before opening the next Popover.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // Inline priority edit via PriorityIcon Popover
    const priorityTrigger = card.querySelector<HTMLButtonElement>('button[aria-label="Change priority: Medium"]')!;
    expect(priorityTrigger.getAttribute("type")).toBe("button");
    await act(async () => priorityTrigger.click());
    const highOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button'))
      .find((btn) => btn.textContent?.trim() === "High");
    expect(highOpt).toBeDefined();
    await act(async () => highOpt!.click());
    expect(onUpdateIssue).toHaveBeenCalledWith("issue-1", { priority: "high" });
    expect(host.querySelector("[data-current-path]")?.getAttribute("data-current-path")).toBe("/");
  });

  it("blocks dragging, quick-add, and inline edits for read-only viewers", async () => {
    mocks.companyMode = "readonly";
    await renderInRouter(
      <KanbanBoard issues={[makeIssue()]} onUpdateIssue={vi.fn()} />,
    );

    expect(host.querySelector('button[aria-label^="New Work Item in "]')).toBeNull();
    const card = host.querySelector<HTMLElement>('[data-kanban-card="issue-1"]')!;
    expect(card.getAttribute("role")).toBeNull();
    expect(card.getAttribute("tabindex")).toBeNull();
    expect(card.querySelectorAll("button")).toHaveLength(0);
  });

  it("falls back safely to writable when CompanyProvider/DialogProvider are absent or canWrite is omitted", async () => {
    mocks.companyMode = "missing";
    mocks.dialogMode = "missing";
    await renderInRouter(
      <KanbanBoard issues={[]} onUpdateIssue={vi.fn()} />,
    );

    const quickAdd = host.querySelector<HTMLButtonElement>('button[aria-label="New Work Item in 대기"]');
    expect(quickAdd).not.toBeNull();
    await act(async () => quickAdd!.click());
    expect(mocks.openNewIssue).not.toHaveBeenCalled();

    mocks.companyMode = "partial";
    mocks.dialogMode = "present";
    await renderInRouter(
      <KanbanBoard issues={[makeIssue()]} onUpdateIssue={vi.fn()} />,
    );
    const partialQuickAdd = host.querySelector<HTMLButtonElement>('button[aria-label="New Work Item in 대기"]')!;
    await act(async () => partialQuickAdd.click());
    expect(mocks.openNewIssue).toHaveBeenCalledWith({ status: "todo" });
  });
});
