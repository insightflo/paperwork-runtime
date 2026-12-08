// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useDismissedInboxItems } from "../hooks/useInboxBadge";
import { InboxQuickSearch, matchesInboxSearch } from "../components/inbox/InboxQuickSearch";
import { ToastProvider } from "../context/ToastContext";
import { ToastViewport } from "../components/ToastViewport";
import { Inbox } from "../pages/Inbox";
import { agentsApi } from "../api/agents";
import { loadDismissedInboxItems } from "../lib/inbox";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const state = {
  canWrite: true,
  canAdmin: true,
  dashboard: { agents: { error: 0 }, costs: { monthBudgetCents: 1000, monthUtilizationPercent: 90 } },
};
const ISSUE = {
  id: "issue-1", identifier: "TST-42", title: "Deploy billing fix", status: "in_progress",
  priority: "high", updatedAt: "2026-01-01T02:00:00Z", lastExternalCommentAt: "2026-01-01T02:00:00Z",
  isUnreadForMe: false, assigneeAgentId: "agent-1", description: null, project: null,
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
  useLocation: () => ({ pathname: "/inbox/all", search: "", hash: "" }),
}));
vi.mock("../context/CompanyContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context/CompanyContext")>()),
  useCompany: () => ({ selectedCompanyId: "company-1", canWrite: state.canWrite, canAdmin: state.canAdmin }),
}));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../api/approvals", () => ({ approvalsApi: { list: vi.fn(async () => [APPROVAL]), approve: vi.fn(), reject: vi.fn() } }));
vi.mock("../api/agents", () => ({
  agentsApi: {
    list: vi.fn(async () => [{ id: "agent-1", name: "AliceBot" }]),
    wakeup: vi.fn(async () => ({ id: "run-2", agentId: "agent-1", status: "queued" })),
  },
}));
vi.mock("../api/access", () => ({ accessApi: { listJoinRequests: vi.fn(async () => []), approveJoinRequest: vi.fn(), rejectJoinRequest: vi.fn() } }));
vi.mock("../api/dashboard", () => ({ dashboardApi: { summary: vi.fn(async () => state.dashboard) } }));
vi.mock("../api/issues", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/issues")>()),
  issuesApi: { list: vi.fn(async () => [ISSUE]), markRead: vi.fn(async () => undefined) },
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

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function DismissHarness() {
  const { dismissed, dismiss, undismiss } = useDismissedInboxItems();
  return (
    <div>
      <span data-testid="state">{dismissed.has("run:r1") ? "hidden" : "visible"}</span>
      <button type="button" data-testid="do-dismiss" onClick={() => dismiss("run:r1")}>Dismiss</button>
      <button type="button" data-testid="do-undismiss" onClick={() => undismiss("run:r1")}>Undo</button>
    </div>
  );
}

function SearchHarness() {
  const [query, setQuery] = useState("");
  return <InboxQuickSearch value={query} onChange={setQuery} matchCount={1} totalCount={3} />;
}

describe("UI/UX Round 1 Unit G: Inbox triage ergonomics (#1297)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); });
  beforeEach(() => {
    state.canWrite = true;
    state.canAdmin = true;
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

  const renderInbox = async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={qc}><ToastProvider><Inbox /><ToastViewport /></ToastProvider></QueryClientProvider>);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };

  it("useDismissedInboxItems dismisses and undismisses in both state and storage", async () => {
    await act(async () => root.render(<DismissHarness />));
    expect(host.querySelector('[data-testid="state"]')?.textContent).toBe("visible");
    await act(async () => { (host.querySelector('[data-testid="do-dismiss"]') as HTMLButtonElement).click(); });
    expect(host.querySelector('[data-testid="state"]')?.textContent).toBe("hidden");
    expect(loadDismissedInboxItems().has("run:r1")).toBe(true);
    await act(async () => { (host.querySelector('[data-testid="do-undismiss"]') as HTMLButtonElement).click(); });
    expect(host.querySelector('[data-testid="state"]')?.textContent).toBe("visible");
    expect(loadDismissedInboxItems().has("run:r1")).toBe(false);
  });

  it("InboxQuickSearch filters case-insensitively, clears with ×/Esc, and respects dialog guard on /", async () => {
    expect(matchesInboxSearch(["Deploy billing fix", "TST-42", "AliceBot"], "tst-42 alice")).toBe(true);
    expect(matchesInboxSearch(["Deploy billing fix", null, undefined], "missing")).toBe(false);
    expect(matchesInboxSearch([null], "   ")).toBe(true);

    await act(async () => root.render(<SearchHarness />));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Filter inbox"]')!;
    expect(input).toBeTruthy();

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-state", "open");
    document.body.appendChild(dialog);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "/" })); });
    expect(document.activeElement).not.toBe(input);
    dialog.remove();

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "/" })); });
    expect(document.activeElement).toBe(input);

    await act(async () => setInput(input, "billing"));
    expect(host.textContent).toContain("1/3");
    const clearBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Clear inbox filter"]')!;
    await act(async () => clearBtn.click());
    expect(input.value).toBe("");

    await act(async () => setInput(input, "alice"));
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(input.value).toBe("");
  });

  it("supports Enter/o open, r retry (with RBAC), x Undo toast, dialog guard, quick search, and focus-visible alert dismiss", async () => {
    await renderInbox();

    const alertDismiss = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(alertDismiss?.className).toContain("focus-visible:opacity-100");

    // Open dialog blocks Enter/o/r/x shortcuts
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-state", "open");
    document.body.appendChild(dialog);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "o" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "x" }));
    });
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-triage-key="approval:appr-1"]')).toBeTruthy();
    dialog.remove();

    // o and Enter open focused item detail route
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "o" })); });
    expect(navigateSpy).toHaveBeenCalledWith("/approvals/appr-1");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); });
    expect(navigateSpy).toHaveBeenCalledTimes(2);

    // x archives focused approval and shows Undo toast that restores it
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "x" })); });
    expect(host.querySelector('[data-triage-key="approval:appr-1"]')).toBeNull();
    const undoBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Undo");
    expect(undoBtn).toBeDefined();
    await act(async () => { undoBtn!.click(); });
    expect(host.querySelector('[data-triage-key="approval:appr-1"]')).toBeTruthy();

    // Quick search narrows to TST-42 / run-1, then r retries failed run
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter inbox"]')!;
    await act(async () => setInput(filterInput, "run-1"));
    expect(host.querySelectorAll("[data-triage-key]")).toHaveLength(1);
    expect(host.querySelector('[data-triage-key="run:run-1"]')).toBeTruthy();

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" })); });
    expect(agentsApi.wakeup).toHaveBeenCalledWith("agent-1", expect.objectContaining({ reason: "retry_failed_run" }));
  });

  it("blocks r retry shortcut when viewer lacks write permission", async () => {
    state.canWrite = false;
    await renderInbox();
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter inbox"]')!;
    await act(async () => setInput(filterInput, "run-1"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" })); });
    expect(agentsApi.wakeup).not.toHaveBeenCalled();
  });
});
