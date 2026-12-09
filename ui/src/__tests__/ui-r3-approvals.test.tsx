/** @vitest-environment jsdom */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval } from "@paperwork/shared";
import { Approvals } from "../pages/Approvals";
import { ApprovalDetail } from "../pages/ApprovalDetail";
import { approvalsApi } from "../api/approvals";
import { ToastProvider } from "../context/ToastContext";
import { ToastViewport } from "../components/ToastViewport";
import { PAGE_SIZE } from "../components/CompactPagination";
import { resolveApprovalDecisionTarget } from "../lib/approval-decision-target";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const nav = vi.hoisted(() => ({
  companyId: "company-1", canWrite: true, canAdmin: true,
  pathname: "/approvals/pending", approvalId: "appr-detail-1",
  navigate: vi.fn(), setSelectedCompanyId: vi.fn(),
}));

vi.mock("../api/approvals", () => ({
  approvalsApi: {
    list: vi.fn(), get: vi.fn(), approve: vi.fn(), reject: vi.fn(),
    requestRevision: vi.fn(), resubmit: vi.fn(),
    listComments: vi.fn(async () => []), addComment: vi.fn(), listIssues: vi.fn(async () => []),
  },
}));
vi.mock("../api/agents", () => ({ agentsApi: { list: vi.fn(async () => []), remove: vi.fn() } }));
vi.mock("../context/CompanyContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context/CompanyContext")>()),
  useCompany: () => ({
    selectedCompanyId: nav.companyId, canWrite: nav.canWrite, canAdmin: nav.canAdmin,
    currentRole: nav.canAdmin && nav.canWrite ? "owner" : "viewer",
    setSelectedCompanyId: nav.setSelectedCompanyId,
  }),
}));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, toggleSidebar: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => <a href={to} className={className}>{children}</a>,
  useNavigate: () => nav.navigate, useLocation: () => ({ pathname: nav.pathname }),
  useParams: () => ({ approvalId: nav.approvalId }), useSearchParams: () => [new URLSearchParams()],
}));
vi.mock("../components/CardHumanSummary", () => ({ CardHumanSummary: () => null }));
vi.mock("../components/HumanReviewPacket", () => ({ HumanReviewPacket: () => null }));
vi.mock("../components/PageSkeleton", () => ({ PageSkeleton: () => <div data-testid="skeleton" /> }));

function makeApproval(id: string, overrides: Partial<Approval> = {}): Approval {
  return {
    id, companyId: "company-1", type: "hire_agent", status: "pending",
    payload: { name: `Agent ${id}`, role: "engineer", agentId: `agent-${id}` },
    requestedByAgentId: null, requestedByUserId: "board", requestedByPluginId: null,
    decisionNote: null, decidedByUserId: null, decidedAt: null,
    createdAt: new Date("2026-10-01T12:00:00Z"), updatedAt: new Date("2026-10-01T12:00:00Z"),
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 15)); });
const pressKey = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};
async function waitFor<T>(fn: () => T | null | undefined): Promise<T> {
  for (let i = 0; i < 60; i += 1) {
    const val = fn();
    if (val) return val;
    await flush();
  }
  throw new Error("Timed out waiting for condition");
}

async function renderTree(node: ReactNode) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ToastProvider>{node}<ToastViewport /></ToastProvider>
      </QueryClientProvider>,
    );
  });
  await flush();
  await flush();
}

beforeEach(() => {
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  nav.canWrite = true; nav.canAdmin = true; nav.pathname = "/approvals/pending"; nav.approvalId = "appr-detail-1";
  nav.navigate.mockReset();
  window.scrollTo = vi.fn();
  for (const fn of [approvalsApi.list, approvalsApi.get, approvalsApi.approve, approvalsApi.reject, approvalsApi.addComment]) {
    vi.mocked(fn).mockReset();
  }
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
});

describe("UI Round 3 Approvals (R3-07, R3-08)", () => {
  it("resolves page-2+ and concurrently evicted targets safely without throwing", () => {
    const p1 = [makeApproval("p1-a")];
    const p2 = [makeApproval("p2-wf", { type: "workflow_replacement" })];
    expect(resolveApprovalDecisionTarget("p2-wf", p2, p1)).toEqual(p2[0]);
    expect(resolveApprovalDecisionTarget("evicted-id", p1)).toBe("evicted-id");
    expect(() => resolveApprovalDecisionTarget(null, p1)).toThrow("Approval target is unavailable.");
  });

  it("approves a page-2 item absent from the unfiltered snapshot and shows a success toast", async () => {
    const page1 = Array.from({ length: PAGE_SIZE + 1 }, (_, i) =>
      makeApproval(`p1-${i}`, { createdAt: new Date(Date.UTC(2026, 9, 1, 12, 0) - i * 60_000) }),
    );
    const page2Item = makeApproval("page2-only", { createdAt: new Date(Date.UTC(2026, 8, 1)) });
    vi.mocked(approvalsApi.list).mockImplementation(async (_cid, filter) => {
      const f = typeof filter === "object" && filter ? filter : {};
      if (f.status === "revision_requested") return [];
      if (f.offset === PAGE_SIZE) return [page2Item];
      if (f.status === "pending") return page1;
      return page1.slice(0, 5);
    });
    vi.mocked(approvalsApi.approve).mockResolvedValue({ ...page2Item, status: "approved" });

    await renderTree(<Approvals />);
    const nextBtn = await waitFor(() => [...host.querySelectorAll("nav button")].find((b) => b.textContent?.trim() === "Next"));
    await act(async () => { nextBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await waitFor(() => host.querySelector('[data-approval-row="page2-only"]'));

    await act(async () => { pressKey(document.body, "j"); });
    expect(host.querySelector('[data-approval-row="page2-only"]')?.getAttribute("data-pw-selected")).toBe("true");

    await act(async () => { pressKey(document.body, "a"); });
    await waitFor(() => (vi.mocked(approvalsApi.approve).mock.calls.length > 0 ? true : null));

    expect(approvalsApi.approve).toHaveBeenCalledWith(expect.objectContaining({ id: "page2-only" }));
    expect(nav.navigate).toHaveBeenCalledWith("/approvals/page2-only?resolved=approved");
    expect(host.textContent).toContain("Approval confirmed");
  }, 15_000);

  it("supports j/k/Enter/Esc/x keyboard triage and enforces modal, input, modifier, and canWrite guards", async () => {
    const a1 = makeApproval("appr-1", { createdAt: new Date("2026-10-02T12:00:00Z") });
    const a2 = makeApproval("appr-2", { createdAt: new Date("2026-10-01T12:00:00Z") });
    vi.mocked(approvalsApi.list).mockImplementation(async (_cid, filter) => {
      const f = typeof filter === "object" && filter ? filter : {};
      return f.status === "revision_requested" ? [] : [a1, a2];
    });
    vi.mocked(approvalsApi.reject).mockResolvedValue({ ...a1, status: "rejected" });

    await renderTree(<><input aria-label="Filter" /><Approvals /></>);
    const r1 = await waitFor(() => host.querySelector<HTMLElement>('[data-approval-row="appr-1"]'));
    const r2 = await waitFor(() => host.querySelector<HTMLElement>('[data-approval-row="appr-2"]'));
    const scroll1 = vi.fn(); const scroll2 = vi.fn();
    r1.scrollIntoView = scroll1; r2.scrollIntoView = scroll2;

    await act(async () => { pressKey(document.body, "j"); });
    expect(r1.getAttribute("data-pw-selected")).toBe("true");
    expect(scroll1).toHaveBeenCalledWith({ block: "nearest" });

    await act(async () => { pressKey(document.body, "j"); });
    expect(r1.getAttribute("data-pw-selected")).toBeNull();
    expect(r2.getAttribute("data-pw-selected")).toBe("true");
    expect(scroll2).toHaveBeenCalledWith({ block: "nearest" });

    await act(async () => { pressKey(document.body, "k"); });
    expect(r1.getAttribute("data-pw-selected")).toBe("true");

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog"); modal.setAttribute("data-state", "open");
    document.body.append(modal);
    await act(async () => { pressKey(document.body, "x"); });
    modal.remove();

    await act(async () => {
      pressKey(host.querySelector("input")!, "x");
      pressKey(document.body, "x", { ctrlKey: true });
      pressKey(document.body, "x", { isComposing: true });
    });
    expect(approvalsApi.reject).not.toHaveBeenCalled();

    await act(async () => { pressKey(document.body, "Enter"); });
    expect(nav.navigate).toHaveBeenCalledWith("/approvals/appr-1");
    await act(async () => { pressKey(document.body, "Escape"); });
    expect(r1.getAttribute("data-pw-selected")).toBeNull();

    nav.canWrite = false;
    await renderTree(<Approvals />);
    await act(async () => { pressKey(document.body, "j"); pressKey(document.body, "x"); });
    expect(host.querySelector('[data-approval-row="appr-1"]')?.getAttribute("data-pw-selected")).toBe("true");
    expect(approvalsApi.reject).not.toHaveBeenCalled();
  });

  it("rolls back optimistic removal on Approvals reject failure and surfaces error alert + toast", async () => {
    const a1 = makeApproval("appr-rollback");
    let rejectPromise!: (err: Error) => void;
    vi.mocked(approvalsApi.list).mockImplementation(async (_cid, filter) => {
      const f = typeof filter === "object" && filter ? filter : {};
      return f.status === "revision_requested" ? [] : [a1];
    });
    vi.mocked(approvalsApi.reject).mockImplementation(() => new Promise((_, rej) => { rejectPromise = rej; }));

    await renderTree(<Approvals />);
    await waitFor(() => host.querySelector('[data-approval-row="appr-rollback"]'));

    await act(async () => { pressKey(document.body, "j"); pressKey(document.body, "x"); });
    await waitFor(() => (!host.querySelector('[data-approval-row="appr-rollback"]') ? true : null));

    await act(async () => { rejectPromise(new Error("Network write conflict")); });
    await waitFor(() => host.querySelector('[data-approval-row="appr-rollback"]'));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Network write conflict");
    expect(host.textContent).toContain("Rejection failed");
  });

  it("rolls back ApprovalDetail failure with toast, supports Cmd+Enter comment submit, and enforces 0 raw hex", async () => {
    const detail = makeApproval("appr-detail-1");
    let rejectDecision!: (err: Error) => void;
    vi.mocked(approvalsApi.get).mockResolvedValue(detail);
    vi.mocked(approvalsApi.reject).mockImplementation(() => new Promise((_, rej) => { rejectDecision = rej; }));
    vi.mocked(approvalsApi.addComment).mockResolvedValue({
      id: "c1", companyId: "company-1", approvalId: "appr-detail-1",
      authorAgentId: null, authorUserId: "board", body: "Ship it", createdAt: new Date(), updatedAt: new Date(),
    });

    await renderTree(<ApprovalDetail />);
    const rejectBtn = await waitFor(() => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Reject"));
    await act(async () => { rejectBtn.click(); });
    await waitFor(() => (host.textContent?.includes("Rejected") ? true : null));

    await act(async () => { rejectDecision(new Error("Approval locked")); });
    await waitFor(() => (host.textContent?.includes("Pending") ? true : null));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Approval locked");

    const textarea = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Ship it");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { pressKey(textarea, "Enter", { metaKey: true }); });
    await flush();
    expect(approvalsApi.addComment).toHaveBeenCalledWith("appr-detail-1", "Ship it");

    for (const rel of ["../lib/approval-decision-target.ts", "../pages/Approvals.tsx", "../pages/ApprovalDetail.tsx", "../components/ApprovalCard.tsx"]) {
      expect(readFileSync(resolve(import.meta.dirname, rel), "utf8"), rel).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
    }
  });
});
