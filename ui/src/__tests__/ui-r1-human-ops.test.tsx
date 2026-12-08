// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorDecisionView } from "@paperwork/shared/types/operator-decision";
import type { MissionHumanOperatorRequest, MissionListItem } from "../api/missions";
import { OperatorDecisionCard } from "../components/OperatorDecisionCard";
import { OperatorDecisionMetaBar } from "../components/OperatorDecisionMetaBar";
import { ToastProvider, useToast, type ToastItem } from "../context/ToastContext";
import { CompanyLanguageProvider } from "../lib/companyLanguage";
import { matchesOperatorSearch } from "../lib/human-operator-labels";
import { HumanOperator } from "../pages/HumanOperator";

const { mockData, resolveSpy, invalidateSpy } = vi.hoisted(() => ({
  mockData: { pendingCards: [] as OperatorDecisionView[], requests: [] as MissionHumanOperatorRequest[], missions: [] as MissionListItem[] },
  resolveSpy: vi.fn().mockResolvedValue({ decision: {}, applied: true, continuation: null }),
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

const TS = "2026-11-11T10:00:00.000Z";
function makeDecision(id: string, overrides: Partial<OperatorDecisionView> = {}): OperatorDecisionView {
  return {
    id, companyId: "company-1", schemaVersion: 1, requestKey: `req:${id}`, status: "pending", priority: "high",
    interactionType: "single_select", title: "Deploy billing v2", description: "Choose rollout strategy",
    sourceType: "workflow_step", sourceId: "step-1", sourceContext: { missionId: "mission-1", workflowId: null, workflowRunId: null, artifactRefs: [] },
    definition: {
      options: [{ id: "opt-a", label: "Canary rollout", description: "Gradual release", facts: [], evidenceRefs: [] }],
      actions: [
        { id: "approve", label: "Approve", outcome: "approve", tone: "primary", requiresSelection: true },
        { id: "hold", label: "Hold", outcome: "hold", tone: "neutral", requiresSelection: false },
      ],
      selection: { min: 1, max: 1 },
      comment: { mode: "optional", label: "Comment", placeholder: "Note", maxLength: 50 },
      approvedScope: [], forbiddenScope: [],
      humanReview: {
        schemaVersion: "human-review-v1", symptom: "Payment worker stalled on queue drain",
        decisionSubject: "Approve billing canary?", evidence: [], interpretation: "Operator approval needed.",
        impact: { ifApproved: "Proceeds.", ifRejected: "Stops.", ifWrong: "Rollback." },
        unresolvedFacts: [], questions: [], recommendedNextStep: "Approve canary.", requiredReviewer: "Human Operator",
      },
    },
    result: null, issueId: "issue-1", issueIdentifier: "OPS-42", issueTitle: "Billing rollout", missionTitle: "Payments Q4",
    continuationMode: "issue_current_assignee", requestedBy: { type: "agent", id: "agent-billing-01" },
    resolvedByUserId: null, resolvedAt: null, cancelledAt: null, createdAt: TS, updatedAt: TS, continuation: null,
    ...overrides,
  };
}

function makeRequest(id: string, title: string, summary: string, missionTitle: string): MissionHumanOperatorRequest {
  return {
    id, companyId: "company-1", missionId: "mission-1", missionTitle, missionStatus: "active", issueId: "issue-1",
    title, summary, timestamp: TS,
    event: { id: `ev-${id}`, companyId: "company-1", scope: { missionId: "mission-1", issueId: "issue-1" }, sourceRef: { type: "activity_log", id, table: "activity_log" }, eventType: "owner_diagnosis", title, summary, timestamp: TS, actor: { type: "agent", id: "agent-alpha-9" } },
  };
}

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
}

let host: HTMLDivElement;
let root: Root;

describe("UI/UX R1-09 Human Operator & Decision Card ergonomics", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    resolveSpy.mockClear(); invalidateSpy.mockClear();
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });

  it("matchesOperatorSearch filters cards and requests by title, symptom, mission, agent, and ID", () => {
    const decision = makeDecision("dec-9f8a7b6c");
    const request = makeRequest("req-112233", "Escalation on auth", "OAuth refresh token expired", "Identity Hardening");
    expect(matchesOperatorSearch({ decision, scope: { lifecycle: "active", missionStatus: "active" } }, "")).toBe(true);
    expect(matchesOperatorSearch(decision, "BILLING V2")).toBe(true);
    expect(matchesOperatorSearch(decision, "queue drain")).toBe(true);
    expect(matchesOperatorSearch(decision, "payments q4")).toBe(true);
    expect(matchesOperatorSearch(decision, "agent-billing")).toBe(true);
    expect(matchesOperatorSearch(decision, "dec-9f8a")).toBe(true);
    expect(matchesOperatorSearch(decision, "nonexistent-needle")).toBe(false);
    expect(matchesOperatorSearch(request, "oauth refresh")).toBe(true);
    expect(matchesOperatorSearch(request, "identity hardening")).toBe(true);
    expect(matchesOperatorSearch(request, "agent-alpha")).toBe(true);
    expect(matchesOperatorSearch(request, "req-112233")).toBe(true);
    expect(matchesOperatorSearch({ id: "x1", agentName: "TriageBot" }, "triagebot")).toBe(true);
  });

  it("OperatorDecisionCard shows live char counter with >=90% warning and submits on Cmd/Ctrl+Enter only", async () => {
    const onResolve = vi.fn().mockResolvedValue(undefined);
    await act(async () => root.render(<CompanyLanguageProvider language="ko"><OperatorDecisionCard decision={makeDecision("dec-1")} onResolve={onResolve} /></CompanyLanguageProvider>));
    const textarea = host.querySelector("textarea")!;
    const counter = host.querySelector("[data-operator-decision-char-count]")!;
    expect(counter.textContent).toBe("0 / 50");
    expect(counter.getAttribute("data-near-limit")).toBe("false");
    expect(host.querySelector("[data-operator-decision-shortcut-hint]")?.textContent).toBe("⌘↵ 제출");

    // Plain Enter must NOT submit
    act(() => { (host.querySelector('[data-operator-decision-option="opt-a"]') as HTMLElement).click(); });
    setControlValue(textarea, "proceed");
    expect(counter.textContent).toBe("7 / 50");
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onResolve).not.toHaveBeenCalled();

    // Near limit (>= 90% of 50 = 45 chars) highlights warning state
    setControlValue(textarea, "a".repeat(45));
    expect(counter.textContent).toBe("45 / 50");
    expect(counter.getAttribute("data-near-limit")).toBe("true");

    // Cmd+Enter submits primary action with trimmed comment
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); });
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith("dec-1", { actionId: "approve", selectedOptionIds: ["opt-a"], comment: "a".repeat(45) });

    // Ctrl+Enter also submits
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
    expect(onResolve).toHaveBeenCalledTimes(2);
  });

  it("OperatorDecisionMetaBar copies decision deep-link and ID with accessible Copied feedback", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await act(async () => root.render(
      <CompanyLanguageProvider language="en"><OperatorDecisionMetaBar decision={makeDecision("dec-copy-7")} isChoiceCard={false} decisionPointLabel={null} /></CompanyLanguageProvider>,
    ));
    const linkBtn = host.querySelector<HTMLButtonElement>("[data-operator-decision-copy-link]")!;
    const idBtn = host.querySelector<HTMLButtonElement>("[data-operator-decision-copy-id]")!;
    const live = host.querySelector('[role="status"][aria-live="polite"]')!;

    await act(async () => { linkBtn.click(); });
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("#decision-dec-copy-7"));
    expect(linkBtn.textContent).toContain("Copied");
    expect(live.textContent).toContain("Decision link copied");

    await act(async () => { idBtn.click(); });
    expect(writeText).toHaveBeenCalledWith("dec-copy-7");
    expect(idBtn.textContent).toContain("Copied");
    expect(live.textContent).toContain("Decision ID copied");

    // Safe fallback when clipboard API is absent
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    await act(async () => { linkBtn.click(); });
  });

  it("HumanOperator quick-filters with /, Esc, Clear/Reset filter CTA and pushes a resolve toast", async () => {
    const now = new Date(TS);
    mockData.missions = [{ id: "mission-1", companyId: "company-1", ownerAgentId: "owner-1", title: "Payments Q4", description: null, status: "active", goalId: null, startedAt: null, completedAt: null, createdAt: now, updatedAt: now }];
    mockData.pendingCards = [makeDecision("dec-toast-1")];
    mockData.requests = [makeRequest("req-1", "Rotate API key", "Stale secret detected", "Security Ops")];

    let latestToasts: ToastItem[] = [];
    function ToastSpy() { latestToasts = useToast().toasts; return null; }

    await act(async () => root.render(
      <ToastProvider><CompanyLanguageProvider language="en"><ToastSpy /><HumanOperator /></CompanyLanguageProvider></ToastProvider>,
    ));
    const filterInput = host.querySelector<HTMLInputElement>("[data-human-operator-filter-input]")!;
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true })); });
    expect(document.activeElement).toBe(filterInput);

    // Filter down to 1 of 2 items
    setControlValue(filterInput, "billing");
    expect(host.querySelector("[data-human-operator-filter-count]")?.textContent).toBe("1 / 2");
    expect(host.textContent).toContain("Approve billing canary?");
    expect(host.textContent).not.toContain("Rotate API key");

    // Zero matches shows Reset filter CTA; clicking resets
    setControlValue(filterInput, "no-such-item");
    expect(host.querySelector("[data-human-operator-filter-count]")?.textContent).toBe("0 / 2");
    const resetBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Reset filter")!;
    act(() => { resetBtn.click(); });
    expect(filterInput.value).toBe("");

    // Esc clears active query
    setControlValue(filterInput, "rotate");
    act(() => { filterInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(filterInput.value).toBe("");

    // Resolving a decision card triggers success toast
    act(() => { (host.querySelector('[data-operator-decision-option="opt-a"]') as HTMLElement).click(); });
    await act(async () => { ([...host.querySelectorAll("button")].find((b) => b.textContent === "Approve") as HTMLElement).click(); });
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(latestToasts.some((t) => t.tone === "success" && t.title === "Decision resolved")).toBe(true);
  });
});
