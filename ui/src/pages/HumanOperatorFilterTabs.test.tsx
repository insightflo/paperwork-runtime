/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HumanOperatorRequestStateV1 } from "@paperwork/shared/types/human-operator-request-state";
import type { OperatorDecisionView } from "@paperwork/shared/types/operator-decision";
import type { MissionHumanOperatorRequest, MissionListItem } from "../api/missions";
import { CompanyLanguageProvider } from "../lib/companyLanguage";
import { HumanOperator } from "./HumanOperator";

const { mockState } = vi.hoisted(() => ({
  mockState: {
    pendingCards: [] as OperatorDecisionView[],
    requests: [] as MissionHumanOperatorRequest[],
    missions: [] as MissionListItem[],
  },
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn().mockResolvedValue(undefined) }),
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => {
    if (queryKey[0] === "operator-decisions") {
      return { data: { data: mockState.pendingCards, page: { nextCursor: null } }, isLoading: false, isFetching: false, error: null, refetch: vi.fn() };
    }
    if (queryKey[0] === "missions" && queryKey[2] === "human-operator-requests") {
      return { data: mockState.requests, isLoading: false, isFetching: false, isStale: false, error: null, refetch: vi.fn() };
    }
    return { data: mockState.missions, isLoading: false, isFetching: false, isStale: false, error: null, refetch: vi.fn() };
  },
}));
vi.mock("../api/operator-decisions", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api/operator-decisions")>(),
  operatorDecisionsApi: { resolve: vi.fn().mockResolvedValue({ decision: {}, applied: true, continuation: null }) },
}));
vi.mock("../context/CompanyContext", async (importOriginal) => ({
  ...await importOriginal<typeof import("../context/CompanyContext")>(),
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../components/ExternalAutomationApprovals", () => ({ ExternalAutomationApprovals: () => <section>External automation approvals</section> }));
vi.mock("../lib/router", () => ({ Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => <a href={to} className={className}>{children}</a> }));

const TS = "2026-12-09T09:49:00.000Z";
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

function makeDecision(id: string, priority: OperatorDecisionView["priority"], title: string): OperatorDecisionView {
  return {
    id, companyId: "company-1", schemaVersion: 1, requestKey: `req:${id}`, status: "pending", priority,
    interactionType: "single_select", title, description: "Choose next step",
    sourceType: "workflow_step", sourceId: `step-${id}`, sourceContext: { missionId: "mission-1", workflowId: null, workflowRunId: null, artifactRefs: [] },
    definition: {
      options: [{ id: "opt-1", label: "Proceed", description: "Continue flow", facts: [], evidenceRefs: [] }],
      actions: [{ id: "approve", label: "Approve", outcome: "approve", tone: "primary", requiresSelection: true }],
      selection: { min: 1, max: 1 },
      comment: { mode: "optional", label: "Comment", placeholder: null, maxLength: 100 },
      approvedScope: [], forbiddenScope: [],
      humanReview: {
        schemaVersion: "human-review-v1", symptom: `Symptom: ${title}`, decisionSubject: title,
        evidence: [], interpretation: "Decision needed.",
        impact: { ifApproved: "Proceeds.", ifRejected: "Stops.", ifWrong: "Rollback." },
        unresolvedFacts: [], questions: [], recommendedNextStep: "Select option.", requiredReviewer: "Human Operator",
      },
    },
    result: null, issueId: uuid(10), issueIdentifier: "RES-1", issueTitle: title, missionTitle: "Mobile Audit",
    continuationMode: "issue_current_assignee", requestedBy: { type: "agent", id: "agent-1" },
    resolvedByUserId: null, resolvedAt: null, cancelledAt: null, createdAt: TS, updatedAt: TS, continuation: null,
  };
}

function makeCompactRequest(
  id: string,
  title: string,
  status: "resolved" | "cancelled",
  options: { attention?: boolean | null; selectedOptionIds?: string[] } = {},
): MissionHumanOperatorRequest {
  const eventId = uuid(status === "resolved" ? 101 : 102);
  const ownerIssue = uuid(201);
  const state: HumanOperatorRequestStateV1 = {
    schemaVersion: 1, identity: "exact", reasonCode: null, decisionEventId: eventId, ownerActionIssueId: ownerIssue, sourceIssueId: null,
    decision: {
      id: uuid(status === "resolved" ? 301 : 302), requestKey: `moi1:${eventId}`, sourceId: eventId, status,
      result: status === "resolved"
        ? { actionId: "submit", outcome: "submit", selectedOptionIds: options.selectedOptionIds ?? ["retry-revised-input"], comment: null }
        : null,
      resolvedAt: status === "resolved" ? TS : null,
      cancelledAt: status === "cancelled" ? TS : null,
      continuationMode: "issue_current_assignee",
    },
    continuation: null,
    attention: options.attention ?? (status === "resolved"),
  };
  return {
    id, companyId: "company-1", missionId: "mission-1", missionTitle: "Mobile Audit", missionStatus: "active", issueId: ownerIssue,
    title, summary: "증상: 재시도 필요\n쉬운 해석: 입력 수정 후 재시도했습니다.", timestamp: TS, requestState: state,
    event: { id: eventId, companyId: "company-1", scope: { missionId: "mission-1", issueId: ownerIssue }, sourceRef: { type: "activity_log", id, table: "activity_log" }, eventType: "owner_diagnosis", title, summary: "Done", timestamp: TS },
  };
}

function pressKey(target: EventTarget, key: string) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

let host: HTMLDivElement;
let root: Root;

describe("HumanOperator mobile layout & filter tab regressions", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const now = new Date(TS);
    mockState.missions = [{ id: "mission-1", companyId: "company-1", ownerAgentId: "owner-1", title: "Mobile Audit", description: null, status: "active", goalId: null, startedAt: null, completedAt: null, createdAt: now, updatedAt: now }];
    mockState.pendingCards = [
      makeDecision("dec-crit", "critical", "Approve high-risk deploy"),
      makeDecision("dec-std", "medium", "Review retry budget"),
    ];
    mockState.requests = [
      makeCompactRequest("req-resolved", "Retry revised payload for mobile mission", "resolved", { attention: true, selectedOptionIds: ["retry-revised-input"] }),
      makeCompactRequest("req-cancelled", "Stale fallback request", "cancelled", { attention: false }),
    ];
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
  });

  it("wraps compact resolved and cancelled history rows safely on narrow mobile viewports", async () => {
    await act(async () => root.render(<CompanyLanguageProvider language="ko"><HumanOperator /></CompanyLanguageProvider>));

    const pageRoot = host.querySelector<HTMLElement>('[data-pw-number-shortcuts="page"]')!;
    expect(pageRoot.className).toContain("min-w-0");
    expect(pageRoot.className).toContain("max-w-full");

    const folds = [...host.querySelectorAll<HTMLDetailsElement>("details[data-human-operator-history-fold]")];
    expect(folds).toHaveLength(2);

    for (const fold of folds) {
      const li = fold.closest("li")!;
      expect(li.className).toContain("min-w-0");
      expect(li.className).toContain("max-w-full");
      expect(li.className).toContain("overflow-hidden");

      const summary = fold.querySelector("summary")!;
      expect(summary.className).toContain("min-w-0");
      expect(summary.className).toContain("max-w-full");
      expect(summary.className).toContain("flex-wrap");
      expect(summary.className).toContain("sm:flex-nowrap");
    }

    const resolvedSummary = folds[0]!.querySelector("summary")!;
    const outcomeSpan = [...resolvedSummary.querySelectorAll("span")].find((el) => el.textContent?.includes("retry-revised-input"))!;
    expect(outcomeSpan).toBeTruthy();
    expect(outcomeSpan.className).toContain("min-w-0");
    expect(outcomeSpan.className).toContain("max-w-full");
    expect(outcomeSpan.className).toContain("break-words");
    expect(outcomeSpan.className).not.toContain("shrink-0");
  });

  it("uses a responsive multi-row grid on mobile for the status strip so Korean labels stay legible", async () => {
    await act(async () => root.render(<CompanyLanguageProvider language="ko"><HumanOperator /></CompanyLanguageProvider>));

    const strip = host.querySelector<HTMLElement>("[data-human-operator-status-strip]")!;
    expect(strip).not.toBeNull();
    expect(strip.getAttribute("role")).toBe("group");
    expect(strip.className).toContain("grid");
    expect(strip.className).toContain("grid-cols-2");
    expect(strip.className).toContain("sm:grid-cols-5");
    expect(strip.className).toContain("h-auto");
    expect(strip.className).toContain("min-w-0");
    expect(strip.className).toContain("max-w-full");

    const cells = [...strip.querySelectorAll<HTMLElement>(".cockpit-cell")];
    expect(cells).toHaveLength(5);
    expect(cells.every((cell) => cell.className.includes("px-2.5") && cell.className.includes("py-2"))).toBe(true);
    expect(cells[4]!.className).toContain("col-span-2");
    expect(cells[4]!.className).toContain("sm:col-span-1");

    const stripText = strip.textContent ?? "";
    for (const label of ["대기 카드", "요청", "주의 필요", "활성/계획", "표시"]) {
      expect(stripText).toContain(label);
    }

    const toolbar = host.querySelector<HTMLElement>(".cockpit-toolbar")!;
    expect(toolbar.className).toContain("flex-wrap");
    expect(toolbar.className).toContain("sm:flex-nowrap");
    expect(toolbar.className).toContain("min-w-0");
  });

  it("preserves 1-4 filter tabs, / search shortcut, and semantic-token hygiene", async () => {
    await act(async () => root.render(<CompanyLanguageProvider language="en"><HumanOperator /></CompanyLanguageProvider>));

    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((t) => t.getAttribute("data-human-operator-tab"))).toEqual(["all", "pending", "resolved", "high_risk"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");

    act(() => { pressKey(document.body, "2"); });
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(host.textContent).toContain("Approve high-risk deploy");
    expect(host.textContent).not.toContain("Retry revised payload for mobile mission");

    act(() => { pressKey(document.body, "3"); });
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(host.textContent).toContain("Retry revised payload for mobile mission");

    act(() => { pressKey(document.body, "4"); });
    expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");
    expect(host.textContent).toContain("Approve high-risk deploy");
    expect(host.textContent).not.toContain("Review retry budget");

    const input = host.querySelector<HTMLInputElement>("[data-human-operator-filter-input]")!;
    act(() => { pressKey(window, "/"); });
    expect(document.activeElement).toBe(input);

    const src = readFileSync(resolve(import.meta.dirname, "./HumanOperator.tsx"), "utf8");
    expect(src).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
    expect(src).not.toMatch(/\bslate-\d{2,3}\b/);
  });
});
