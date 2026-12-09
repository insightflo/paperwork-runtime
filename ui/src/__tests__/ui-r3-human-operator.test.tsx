// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HumanOperatorRequestStateV1 } from "@paperwork/shared/types/human-operator-request-state";
import type { OperatorDecisionView } from "@paperwork/shared/types/operator-decision";
import type { MissionHumanOperatorRequest, MissionListItem } from "../api/missions";
import { ToastProvider, useToast, type ToastItem } from "../context/ToastContext";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { CompanyLanguageProvider } from "../lib/companyLanguage";
import { HumanOperator } from "../pages/HumanOperator";

const { mockData, resolveSpy, invalidateSpy } = vi.hoisted(() => ({
  mockData: { pendingCards: [] as OperatorDecisionView[], requests: [] as MissionHumanOperatorRequest[], missions: [] as MissionListItem[] },
  resolveSpy: vi.fn(),
  invalidateSpy: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: invalidateSpy }),
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => {
    if (queryKey[0] === "operator-decisions") return { data: { data: mockData.pendingCards, page: { nextCursor: null } }, isLoading: false, isFetching: false, error: null, refetch: vi.fn() };
    if (queryKey[0] === "missions" && queryKey[2] === "human-operator-requests") return { data: mockData.requests, isLoading: false, isFetching: false, isStale: false, error: null, refetch: vi.fn() };
    return { data: mockData.missions, isLoading: false, isFetching: false, isStale: false, error: null, refetch: vi.fn() };
  },
}));
vi.mock("../api/operator-decisions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/operator-decisions")>();
  return { ...actual, operatorDecisionsApi: { ...actual.operatorDecisionsApi, resolve: resolveSpy } };
});
vi.mock("../context/CompanyContext", async (importOriginal) => ({ ...await importOriginal<typeof import("../context/CompanyContext")>(), useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../components/ExternalAutomationApprovals", () => ({ ExternalAutomationApprovals: () => <section>External automation approvals</section> }));
vi.mock("../lib/router", () => ({ Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => <a href={to} className={className}>{children}</a> }));

const TS = "2026-12-09T09:00:00.000Z";
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

function makeDecision(id: string, priority: OperatorDecisionView["priority"], title: string): OperatorDecisionView {
  return {
    id, companyId: "company-1", schemaVersion: 1, requestKey: `req:${id}`, status: "pending", priority,
    interactionType: "single_select", title, description: "Choose rollout strategy",
    sourceType: "workflow_step", sourceId: `step-${id}`, sourceContext: { missionId: "mission-1", workflowId: null, workflowRunId: null, artifactRefs: [] },
    definition: {
      options: [
        { id: "opt-1", label: "Canary 10%", description: "Low blast radius", facts: [], evidenceRefs: [] },
        { id: "opt-2", label: "Canary 50%", description: "Faster signal", facts: [], evidenceRefs: [] },
        { id: "opt-3", label: "Full rollout", description: "Immediate cutover", facts: [], evidenceRefs: [] },
        { id: "opt-4", label: "Defer release", description: "Wait for window", facts: [], evidenceRefs: [] },
      ],
      actions: [
        { id: "approve", label: "Approve", outcome: "approve", tone: "primary", requiresSelection: true },
        { id: "hold", label: "Hold", outcome: "hold", tone: "neutral", requiresSelection: false },
      ],
      selection: { min: 1, max: 1 },
      comment: { mode: "optional", label: "Comment", placeholder: "Note", maxLength: 100 },
      approvedScope: [], forbiddenScope: [],
      humanReview: {
        schemaVersion: "human-review-v1", symptom: `Symptom for ${title}`, decisionSubject: title,
        evidence: [], interpretation: "Operator decision required.",
        impact: { ifApproved: "Proceeds.", ifRejected: "Stops.", ifWrong: "Rollback." },
        unresolvedFacts: [], questions: [], recommendedNextStep: "Select one option.", requiredReviewer: "Human Operator",
      },
    },
    result: null, issueId: uuid(10), issueIdentifier: "OPS-1", issueTitle: title, missionTitle: "Payments Q4",
    continuationMode: "issue_current_assignee", requestedBy: { type: "agent", id: "agent-1" },
    resolvedByUserId: null, resolvedAt: null, cancelledAt: null, createdAt: TS, updatedAt: TS, continuation: null,
  };
}

function makeResolvedRequest(id: string, title: string, attention = false): MissionHumanOperatorRequest {
  const eventId = uuid(100);
  const ownerIssue = uuid(200);
  const state: HumanOperatorRequestStateV1 = {
    schemaVersion: 1, identity: "exact", reasonCode: null, decisionEventId: eventId, ownerActionIssueId: ownerIssue, sourceIssueId: null,
    decision: {
      id: uuid(300), requestKey: `moi1:${eventId}`, sourceId: eventId, status: "resolved",
      result: { actionId: "approve", outcome: "approve", selectedOptionIds: ["opt-1"], comment: null },
      resolvedAt: TS, cancelledAt: null, continuationMode: "none",
    },
    continuation: null, attention,
  };
  return {
    id, companyId: "company-1", missionId: "mission-1", missionTitle: "Payments Q4", missionStatus: "active", issueId: ownerIssue,
    title, summary: "Resolved request evidence", timestamp: TS, requestState: state,
    event: { id: eventId, companyId: "company-1", scope: { missionId: "mission-1", issueId: ownerIssue }, sourceRef: { type: "activity_log", id, table: "activity_log" }, eventType: "owner_diagnosis", title, summary: "Done", timestamp: TS },
  };
}

function pressKey(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
}

let host: HTMLDivElement;
let root: Root;

describe("UI/UX Round 3 Track 2 — HumanOperator filter tabs, 1-4 quick-select, modal guard & optimistic rollback", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = "";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const now = new Date(TS);
    mockData.missions = [{ id: "mission-1", companyId: "company-1", ownerAgentId: "owner-1", title: "Payments Q4", description: null, status: "active", goalId: null, startedAt: null, completedAt: null, createdAt: now, updatedAt: now }];
    mockData.pendingCards = [
      makeDecision("dec-high", "critical", "Approve production cutover"),
      makeDecision("dec-low", "low", "Tune staging cache TTL"),
    ];
    mockData.requests = [makeResolvedRequest("req-res-1", "Rotate webhook secret", false)];
    resolveSpy.mockReset().mockResolvedValue({ decision: {}, applied: true, continuation: null });
    invalidateSpy.mockClear();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("renders accessible filter tabs with live tabular-nums counts and switches tabs via click, arrows, and 1-4 while yielding global shortcuts", async () => {
    const onNavigateWorkspace = vi.fn();
    function Harness() {
      useKeyboardShortcuts({ onNavigateWorkspace });
      return <CompanyLanguageProvider language="en"><HumanOperator /></CompanyLanguageProvider>;
    }
    await act(async () => root.render(<Harness />));

    expect(host.querySelector('[data-pw-number-shortcuts="page"]')).not.toBeNull();
    const tablist = host.querySelector<HTMLDivElement>('[role="tablist"]')!;
    const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((t) => t.getAttribute("data-human-operator-tab"))).toEqual(["all", "pending", "resolved", "high_risk"]);
    expect(tabs.every((t) => t.type === "button")).toBe(true);
    expect(tabs.map((t) => t.querySelector("[data-human-operator-tab-count]")?.textContent)).toEqual(["3", "2", "1", "1"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");

    // 1-4 switches filter tabs and prevents global workspace navigation
    act(() => { pressKey(document.body, "2"); });
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(onNavigateWorkspace).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Approve production cutover");
    expect(host.textContent).not.toContain("Rotate webhook secret");

    act(() => { pressKey(document.body, "3"); });
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(host.textContent).toContain("Rotate webhook secret");
    expect(host.textContent).not.toContain("Approve production cutover");

    act(() => { pressKey(document.body, "4"); });
    expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");
    expect(host.textContent).toContain("Approve production cutover");
    expect(host.textContent).not.toContain("Tune staging cache TTL");

    // ArrowRight wraps from High-Risk back to All
    act(() => { tabs[3]!.focus(); pressKey(tabs[3]!, "ArrowRight"); });
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("selects options 1-4 when focus is inside a pending decision card and blurs card focus on Esc", async () => {
    await act(async () => root.render(<CompanyLanguageProvider language="en"><HumanOperator /></CompanyLanguageProvider>));
    const card = host.querySelector<HTMLElement>('[data-decision-card-id="dec-high"]')!;
    const heading = card.querySelector<HTMLElement>("[data-operator-decision-heading]")!;
    act(() => { heading.focus(); });

    // Pressing 2 inside the card selects option 2 without switching away from All tab
    act(() => { pressKey(heading, "2"); });
    const opt2 = card.querySelector<HTMLElement>('[data-operator-decision-option="opt-2"]')!;
    expect(opt2.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector('[data-human-operator-tab="all"]')?.getAttribute("aria-selected")).toBe("true");

    // Pressing 4 switches card selection to option 4
    act(() => { pressKey(opt2, "4"); });
    expect(card.querySelector('[data-operator-decision-option="opt-4"]')?.getAttribute("aria-checked")).toBe("true");
    expect(opt2.getAttribute("aria-checked")).toBe("false");

    // Typing numbers inside the card textarea must NOT change selected option
    const textarea = card.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => { textarea.focus(); pressKey(textarea, "1"); });
    expect(card.querySelector('[data-operator-decision-option="opt-4"]')?.getAttribute("aria-checked")).toBe("true");

    // Pressing Esc with empty search blurs active card focus
    act(() => { opt2.focus(); pressKey(opt2, "Escape"); });
    expect(document.activeElement).not.toBe(opt2);

    // Pressing Esc with active search clears search first
    const input = host.querySelector<HTMLInputElement>("[data-human-operator-filter-input]")!;
    setInputValue(input, "cutover");
    act(() => { pressKey(document.body, "Escape"); });
    expect(input.value).toBe("");
  });

  it("enforces unified document-level open-modal guard and isComposing/defaultPrevented on / and 1-4", async () => {
    await act(async () => root.render(<CompanyLanguageProvider language="en"><HumanOperator /></CompanyLanguageProvider>));
    const input = host.querySelector<HTMLInputElement>("[data-human-operator-filter-input]")!;

    for (const [role, attr] of [["dialog", "data-state=open"], ["alertdialog", "data-state=open"], ["region", "aria-modal=true"]] as const) {
      const modal = document.createElement("div");
      modal.setAttribute("role", role);
      const [k, v] = attr.split("=");
      modal.setAttribute(k!, v!);
      document.body.append(modal);

      // Dispatch on window / document.body (outside modal target — Round 1 P2-1)
      act(() => { pressKey(window, "/"); pressKey(document.body, "2"); });
      expect(document.activeElement).not.toBe(input);
      expect(host.querySelector('[data-human-operator-tab="all"]')?.getAttribute("aria-selected")).toBe("true");
      modal.remove();
    }

    // isComposing, modifiers, and defaultPrevented are also blocked
    act(() => { pressKey(window, "/", { isComposing: true }); pressKey(window, "2", { ctrlKey: true }); });
    const prevented = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { window.dispatchEvent(prevented); });
    expect(document.activeElement).not.toBe(input);

    // Closed modal does not block /
    const closedModal = document.createElement("div");
    closedModal.setAttribute("role", "dialog");
    closedModal.setAttribute("data-state", "closed");
    document.body.append(closedModal);
    act(() => { pressKey(window, "/"); });
    expect(document.activeElement).toBe(input);
    closedModal.remove();
  });

  it("applies optimistic decision status on resolve and rolls back with a destructive error toast on failure", async () => {
    let rejectResolve!: (err: Error) => void;
    resolveSpy.mockImplementationOnce(() => new Promise((_res, rej) => { rejectResolve = rej; }));

    let latestToasts: ToastItem[] = [];
    function ToastSpy() { latestToasts = useToast().toasts; return null; }

    await act(async () => root.render(
      <ToastProvider><CompanyLanguageProvider language="en"><ToastSpy /><HumanOperator /></CompanyLanguageProvider></ToastProvider>,
    ));

    const card = host.querySelector<HTMLElement>('[data-decision-card-id="dec-high"]')!;
    act(() => { (card.querySelector('[data-operator-decision-option="opt-1"]') as HTMLElement).click(); });

    const approveBtn = [...card.querySelectorAll("button")].find((b) => b.textContent === "Approve")!;
    act(() => { approveBtn.click(); });

    // Immediately updated optimistically before API rejects
    expect(host.querySelector('[data-human-operator-tab-count="pending"]')?.textContent).toBe("1");
    expect(host.querySelector('[data-human-operator-tab-count="resolved"]')?.textContent).toBe("2");
    expect(card.getAttribute("data-optimistic-status")).toBe("resolved");
    expect(card.querySelector('[data-human-operator-optimistic-status="resolved"]')).not.toBeNull();

    // Reject API call -> rollback counts, clear optimistic status, push destructive error toast & inline alert
    await act(async () => { rejectResolve(new Error("409 conflict")); await Promise.resolve(); });
    expect(host.querySelector('[data-human-operator-tab-count="pending"]')?.textContent).toBe("2");
    expect(host.querySelector('[data-human-operator-tab-count="resolved"]')?.textContent).toBe("1");
    expect(card.getAttribute("data-optimistic-status")).toBeNull();
    expect(latestToasts.some((t) => t.tone === "error" && t.body?.includes("409 conflict"))).toBe(true);
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("409 conflict");
  });

  it("keeps 0 raw hex literals in modified HumanOperator source files", () => {
    for (const rel of ["../lib/human-operator-filter-tabs.ts", "../pages/HumanOperator.tsx"]) {
      const src = readFileSync(resolve(import.meta.dirname, rel), "utf8");
      expect(src, rel).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
    }
  });
});
