// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../context/ToastContext";
import { ToastViewport } from "../components/ToastViewport";
import { Inbox } from "../pages/Inbox";
import { agentsApi } from "../api/agents";
import { approvalsApi } from "../api/approvals";
import { issuesApi } from "../api/issues";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const state = { canWrite: true, canAdmin: true, pathname: "/inbox/all" };
const UNREAD_ISSUE = {
  id: "issue-1", identifier: "TST-99", title: "Fix billing sync", status: "in_progress",
  priority: "high", updatedAt: "2026-01-01T02:00:00Z", lastExternalCommentAt: "2026-01-01T02:00:00Z",
  isUnreadForMe: true, assigneeAgentId: "agent-1", description: null, project: null,
};
const APPROVAL = {
  id: "appr-1", companyId: "company-1", type: "mission_plan", payload: {}, status: "pending",
  createdAt: "2026-01-01T03:00:00Z", updatedAt: "2026-01-01T03:00:00Z", requestedByAgentId: "agent-1",
  requestedByUserId: null, requestedByPluginId: null, decidedAt: null, decisionNote: null,
};
const navigateSpy = vi.fn();

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => navigateSpy,
  useLocation: () => ({ pathname: state.pathname, search: "", hash: "" }),
}));
vi.mock("../context/CompanyContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context/CompanyContext")>()),
  useCompany: () => ({ selectedCompanyId: "company-1", canWrite: state.canWrite, canAdmin: state.canAdmin }),
}));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../api/approvals", () => ({
  approvalsApi: { list: vi.fn(async () => [APPROVAL]), approve: vi.fn(async () => APPROVAL), reject: vi.fn(async () => APPROVAL) },
}));
vi.mock("../api/agents", () => ({
  agentsApi: {
    list: vi.fn(async () => [{ id: "agent-1", name: "AliceBot" }]),
    wakeup: vi.fn(async () => ({ id: "run-2", agentId: "agent-1", status: "queued" })),
  },
}));
vi.mock("../api/access", () => ({ accessApi: { listJoinRequests: vi.fn(async () => []), approveJoinRequest: vi.fn(), rejectJoinRequest: vi.fn() } }));
vi.mock("../api/dashboard", () => ({ dashboardApi: { summary: vi.fn(async () => ({ agents: { error: 0 }, costs: { monthBudgetCents: 0, monthUtilizationPercent: 0 } })) } }));
vi.mock("../api/issues", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/issues")>()),
  issuesApi: { list: vi.fn(async () => [UNREAD_ISSUE]), markRead: vi.fn(async () => ({ id: "issue-1", lastReadAt: new Date() })) },
}));
vi.mock("../hooks/useInboxHeartbeatData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/useInboxHeartbeatData")>()),
  useInboxHeartbeatData: () => ({
    isLoading: false,
    attentionItems: [{ runId: "run-1", agentId: "agent-1", status: "failed", issueId: "issue-1", createdAt: "2026-01-01T00:00:00Z", error: "boom", errorCode: "E_RUN" }],
    liveRuns: [], liveIssueIds: new Set<string>(), hasMore: false, loadingMore: false, loadMore: vi.fn(),
  }),
}));
vi.mock("../components/ApprovalPayload", () => ({ ApprovalPayloadRenderer: () => null, approvalLabel: (type: string) => type }));
vi.mock("../components/PageSkeleton", () => ({ PageSkeleton: () => <div data-testid="skeleton" /> }));
vi.mock("@/components/ui/tabs", () => ({ Tabs: ({ children }: { children?: ReactNode }) => <div>{children}</div> }));
vi.mock("../components/PageTabBar", () => ({ PageTabBar: () => <div /> }));

describe("UI/UX Round 3 Track 1: Inbox bulk triage, shortcuts & rollback (R3-01, R3-02, R3-03)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); });
  beforeEach(() => {
    state.canWrite = true;
    state.canAdmin = true;
    state.pathname = "/inbox/all";
    vi.clearAllMocks();
    localStorage.clear();
    document.body.innerHTML = "";
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const flush = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };
  const renderInbox = async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={qc}><ToastProvider><Inbox /><ToastViewport /></ToastProvider></QueryClientProvider>);
    });
    await flush();
    await flush();
  };

  it("R3-01: supports per-row checkbox, select-all, InboxBulkBar mark-read & bulk archive with Undo, and canWrite guard", async () => {
    await renderInbox();

    // Per-row checkboxes exist with role="checkbox", aria-checked, and non-empty aria-label
    const rowChecks = Array.from(host.querySelectorAll<HTMLButtonElement>('li button[role="checkbox"]'));
    expect(rowChecks).toHaveLength(3);
    for (const cb of rowChecks) {
      expect(cb.getAttribute("type")).toBe("button");
      expect(cb.getAttribute("aria-checked")).toBe("false");
      expect(cb.getAttribute("aria-label")?.trim().length).toBeGreaterThan(0);
    }
    expect(host.querySelector('[role="region"][aria-label="Inbox bulk actions"]')).toBeNull();

    // Selecting row 2 shows floating InboxBulkBar without changing picked detail row
    await act(async () => { rowChecks[1]!.click(); });
    const bar = host.querySelector('[role="region"][aria-label="Inbox bulk actions"]');
    expect(bar).toBeTruthy();
    expect(bar?.textContent).toContain("1 selected");
    expect(host.querySelector('[data-triage-key="approval:appr-1"]')?.getAttribute("aria-current")).toBe("true");

    // Select-all toggles all 3 visible items and Mark read calls issuesApi.markRead
    const selectAll = host.querySelector<HTMLButtonElement>('[data-testid="inbox-select-all"]')!;
    await act(async () => { selectAll.click(); });
    expect(host.querySelector('[data-testid="inbox-bulk-bar"]')?.textContent).toContain("3 selected");

    const markReadBtn = host.querySelector<HTMLButtonElement>('[data-testid="inbox-bulk-mark-read"]')!;
    await act(async () => { markReadBtn.click(); });
    await flush();
    expect(issuesApi.markRead).toHaveBeenCalledWith("issue-1");

    // Bulk Archive dismisses remaining approval + failed run and offers Undo toast
    const bulkArchiveBtn = host.querySelector<HTMLButtonElement>('[data-testid="inbox-bulk-archive"]')!;
    await act(async () => { bulkArchiveBtn.click(); });
    await flush();
    expect(host.querySelector('[data-triage-key="approval:appr-1"]')).toBeNull();
    expect(host.querySelector('[data-triage-key="run:run-1"]')).toBeNull();
    const undoBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Undo");
    expect(undoBtn).toBeDefined();
    await act(async () => { undoBtn!.click(); });
    expect(host.querySelector('[data-triage-key="approval:appr-1"]')).toBeTruthy();
    expect(host.querySelector('[data-triage-key="run:run-1"]')).toBeTruthy();

    // Viewer without write access sees no checkboxes or bulk bar
    state.canWrite = false;
    await renderInbox();
    expect(host.querySelector('button[role="checkbox"]')).toBeNull();
    expect(host.querySelector('[data-testid="inbox-bulk-bar"]')).toBeNull();
  });

  it("R3-02: sets data-pw-number-shortcuts=page, handles 1-4/a/r/e/Esc precedence, and honors modal/modifier/editable guards", async () => {
    await renderInbox();
    expect(host.querySelector('[data-pw-number-shortcuts="page"]')).toBeTruthy();

    // Open alertdialog blocks all triage shortcuts including 1-4, a, e, Esc
    const alertDialog = document.createElement("div");
    alertDialog.setAttribute("role", "alertdialog");
    alertDialog.setAttribute("data-state", "open");
    document.body.appendChild(alertDialog);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e" }));
    });
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(approvalsApi.approve).not.toHaveBeenCalled();
    expect(host.querySelector('[data-triage-key="approval:appr-1"]')).toBeTruthy();
    alertDialog.remove();

    // Modifier keys & composing events are ignored
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", metaKey: true }));
    });
    expect(approvalsApi.approve).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();

    // 1-3 switch filter tabs; 4 narrows to approvals
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "1" })); });
    expect(navigateSpy).toHaveBeenLastCalledWith("/inbox/recent");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "2" })); });
    expect(navigateSpy).toHaveBeenLastCalledWith("/inbox/unread");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "3" })); });
    expect(navigateSpy).toHaveBeenLastCalledWith("/inbox/all");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "4" })); });
    expect(host.querySelector('[data-testid="inbox-telemetry-approvals"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelectorAll("[data-triage-key]")).toHaveLength(1);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "3" })); });
    expect(host.querySelectorAll("[data-triage-key]")).toHaveLength(3);

    // a approves active pending approval
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" })); });
    expect(approvalsApi.approve).toHaveBeenCalledWith(APPROVAL);

    // Esc clears bulk selection first, then clears active detail selection
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-triage-key="run:run-1"]')!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('li button[role="checkbox"]')!.click(); });
    expect(host.querySelector('[data-testid="inbox-bulk-bar"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="inbox-detail"]')?.className).toContain("flex");

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(host.querySelector('[data-testid="inbox-bulk-bar"]')).toBeNull();
    expect(host.querySelector('[data-triage-key="run:run-1"]')?.getAttribute("aria-current")).toBe("true");

    // r retries active failed run, then second Esc clears active detail pick
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" })); });
    expect(agentsApi.wakeup).toHaveBeenCalledWith("agent-1", expect.objectContaining({ reason: "retry_failed_run" }));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(host.querySelector('[data-testid="inbox-detail"]')?.className).toContain("hidden");

    // e archives active item (first item = approval:appr-1)
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "e" })); });
    expect(host.querySelector('[data-triage-key="approval:appr-1"]')).toBeNull();
  });

  it("R3-03: exposes touch-reachable quick actions on mobile and rolls back optimistically hidden item with error toast on failure", async () => {
    let rejectMarkRead!: (err: Error) => void;
    vi.mocked(issuesApi.markRead).mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectMarkRead = reject; }),
    );
    await renderInbox();

    const rowApprove = host.querySelector<HTMLButtonElement>('[data-testid="inbox-row-approve"]')!;
    const rowArchive = host.querySelector<HTMLButtonElement>('[data-testid="inbox-row-archive"]')!;
    const rowRetry = host.querySelector<HTMLButtonElement>('[data-testid="inbox-row-retry"]')!;
    for (const btn of [rowApprove, rowArchive]) {
      expect(btn.className).toContain("min-h-9");
      expect(btn.className).toContain("min-w-9");
      expect(btn.className).toContain("sm:opacity-0");
      expect(btn.className).toContain("sm:group-hover:opacity-100");
      expect(btn.className).toContain("focus-visible:opacity-100");
    }
    expect(rowRetry.className).toContain("min-h-9");

    // Trigger archive on the unread issue row: hidden optimistically while in-flight
    const issueRow = host.querySelector('[data-triage-key="issue:issue-1"]')!.closest("li")!;
    const issueArchiveBtn = issueRow.querySelector<HTMLButtonElement>('[data-testid="inbox-row-archive"]')!;
    await act(async () => { issueArchiveBtn.click(); });
    expect(host.querySelector('[data-triage-key="issue:issue-1"]')).toBeNull();

    // Mutation fails -> item is immediately restored and error toast is displayed
    await act(async () => { rejectMarkRead(new Error("Server offline")); });
    await flush();
    expect(host.querySelector('[data-triage-key="issue:issue-1"]')).toBeTruthy();
    expect(host.textContent).toContain("Failed to archive item");
    expect(host.textContent).toContain("Server offline");
  });
});
