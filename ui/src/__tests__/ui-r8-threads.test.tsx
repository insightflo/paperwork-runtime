// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, IssueComment } from "@paperwork/shared";
import { CommentThread } from "../components/CommentThread";
import { MissionGovernanceThreadPanel } from "../components/MissionGovernanceThreadPanel";
import { CollabChannels } from "../pages/CollabChannels";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { postMessageMock } = vi.hoisted(() => ({ postMessageMock: vi.fn().mockResolvedValue({}) }));
const GOV_THREAD = {
  missionId: "m-1", companyId: "co-1", events: [],
  summary: {
    totalEventCount: 3,
    latestEvents: [
      { id: "e-warn", companyId: "co-1", scope: { missionId: "m-1" }, sourceRef: { type: "issue", id: "i-1" }, eventType: "evidence_missing", title: "Evidence gap detected", summary: "Deploy smoke check missing.", timestamp: "2026-05-20T01:30:00.000Z", severity: "attention", actor: { type: "system" } },
      { id: "e-info", companyId: "co-1", scope: { missionId: "m-1" }, sourceRef: { type: "workflow_run", id: "r-1" }, eventType: "workflow_started", title: "Workflow started", summary: "Owner started run.", timestamp: "2026-05-20T01:00:00.000Z", severity: "info", actor: { type: "agent", id: "a-1" } },
    ],
    openDecisions: [
      { id: "e-crit", companyId: "co-1", scope: { missionId: "m-1" }, sourceRef: { type: "approval", id: "ap-1" }, eventType: "approval_requested", title: "Approval gate blocked", summary: "Owner approval required.", timestamp: "2026-05-20T01:45:00.000Z", severity: "blocked", actor: { type: "board" } },
    ],
  },
};
const COLLAB_CHANNELS = [{ id: "ch-1", slug: "ops", name: "운영", description: "운영 채널", memberAgentIds: ["a-1"], leadAgentId: "a-1" }];
const COLLAB_THREADS = [
  { id: "th-1", title: "배포 점검", status: "open", assignmentCount: 1, replyCount: 2, createdByActorType: "user" },
  { id: "th-2", title: "QA 리뷰", status: "open", assignmentCount: 0, replyCount: 0, createdByActorType: "agent" },
];
const COLLAB_MESSAGES: Record<string, unknown[]> = {
  "th-1": [
    { id: "m-1", authorType: "user", authorId: "u-1", actionKind: "message", targetAgentId: null, body: "카나리 배포 로그 확인 부탁합니다." },
    { id: "m-2", authorType: "agent", authorId: "a-1", actionKind: "channel_result", targetAgentId: null, body: "스모크 테스트 통과했습니다." },
  ],
  "th-2": [],
};

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => {
    const ok = (data: unknown) => ({ data, isLoading: false, isFetching: false, error: null });
    if (queryKey[0] === "missions" && queryKey[3] === "governance-thread") return ok(GOV_THREAD);
    if (queryKey[0] === "collab-channels") return ok(COLLAB_CHANNELS);
    if (queryKey[0] === "collab-threads") return ok(COLLAB_THREADS);
    if (queryKey[0] === "collab-messages") return ok(COLLAB_MESSAGES[String(queryKey[3])] ?? []);
    return ok([{ id: "a-1", name: "Ops Bot" }]);
  },
  useMutation: <I, O>(cfg: { mutationFn: (i: I) => Promise<O>; onSuccess?: (d: O, i: I) => void }) => ({
    mutateAsync: async (i: I) => { const d = await cfg.mutationFn(i); cfg.onSuccess?.(d, i); return d; },
    isPending: false,
  }),
}));
vi.mock("@/lib/router", () => ({ useParams: () => ({}), Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a> }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "co-1" }) }));
vi.mock("../context/ThemeContext", () => ({ useTheme: () => ({ theme: "light" }) }));
vi.mock("../api/collabChannels", () => ({ collabChannelsApi: { postMessage: postMessageMock } }));
vi.mock("../components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) => (
    <textarea data-testid="mock-md-editor" placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  postMessageMock.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
});

const setInput = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  act(() => { el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); });
};

describe("UI Round 8 Track 4 — Threads, Governance & CollabChannels", () => {
  it("filters CommentThread by keyword & kind pills, shows role=alert on submit failure, and shows ⌘Enter hint", async () => {
    const comments: IssueComment[] = [
      { id: "c-1", companyId: "co-1", issueId: "i-1", authorAgentId: null, authorUserId: "u-1", body: "Deploy rollback verified", createdAt: new Date("2026-05-20T01:00:00Z"), updatedAt: new Date("2026-05-20T01:00:00Z") },
    ];
    const linkedRuns = [{ runId: "run-99887766", status: "succeeded", agentId: "a-1", createdAt: "2026-05-20T01:05:00Z", startedAt: "2026-05-20T01:05:00Z" }];
    const agentMap = new Map<string, Agent>([["a-1", { id: "a-1", name: "Ops Bot", status: "idle" } as Agent]]);
    const onAdd = vi.fn().mockRejectedValueOnce(new Error("Network timeout"));

    await act(async () => root.render(<MemoryRouter><CommentThread comments={comments} linkedRuns={linkedRuns} agentMap={agentMap} onAdd={onAdd} /></MemoryRouter>));

    expect(host.textContent).toContain("⌘Enter");
    expect(host.querySelector('[data-testid="comment-thread-match-count"]')?.className).toContain("tabular-nums");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-thread-filter="runs"]')!.click());
    expect(host.querySelector('[data-testid="comment-thread-match-count"]')?.textContent).toContain("1 / 2");
    expect(host.textContent).not.toContain("Deploy rollback verified");
    expect(host.textContent).toContain("run-9988");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="comment-thread-clear-filters"]')!.click());
    setInput(host.querySelector<HTMLInputElement>('[data-testid="comment-thread-search-input"]')!, "rollback");
    expect(host.querySelector('[data-testid="comment-thread-match-count"]')?.textContent).toContain("1 / 2");
    expect(host.textContent).toContain("Deploy rollback verified");

    setInput(host.querySelector<HTMLTextAreaElement>('[data-testid="mock-md-editor"]')!, "Keep this draft");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Comment"]')!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Network timeout");
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="mock-md-editor"]')?.value).toBe("Keep this draft");
  });

  it("filters MissionGovernanceThreadPanel by keyword & severity pills with clear-filter empty state", async () => {
    await act(async () => root.render(<MissionGovernanceThreadPanel missionId="m-1" />));
    expect(host.querySelector('[data-governance-severity="all"]')?.textContent).toContain("3");
    expect(host.querySelector('[data-governance-severity="critical"]')?.textContent).toContain("1");
    expect(host.querySelector('[data-governance-severity="warning"]')?.textContent).toContain("1");
    expect(host.querySelector('[data-governance-severity="info"]')?.textContent).toContain("1");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-governance-severity="critical"]')!.click());
    expect(host.textContent).toContain("Approval gate blocked");
    expect(host.textContent).not.toContain("Evidence gap detected");

    setInput(host.querySelector<HTMLInputElement>('[data-testid="governance-search-input"]')!, "nonexistent-needle");
    expect(host.textContent).toContain("No governance events match the current filter.");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="governance-empty-clear"]')!.click());
    expect(host.textContent).toContain("Evidence gap detected");
    expect(host.textContent).toContain("Approval gate blocked");
  });

  it("supports CollabChannels in-thread message search and per-thread localStorage drafts cleared on send", async () => {
    await act(async () => root.render(<CollabChannels />));
    expect(host.querySelectorAll('[data-testid="message-row"]').length).toBe(2);

    setInput(host.querySelector<HTMLInputElement>('[data-testid="thread-message-search"]')!, "카나리");
    expect(host.querySelectorAll('[data-testid="message-row"]').length).toBe(1);
    expect(host.querySelector('[data-testid="thread-message-match-count"]')?.textContent).toBe("1/2");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="thread-message-search-clear"]')!.click());
    expect(host.querySelectorAll('[data-testid="message-row"]').length).toBe(2);

    setInput(host.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')!, "th-1 임시 초안");
    expect(localStorage.getItem("paperwork.collab.draft.th-1")).toBe("th-1 임시 초안");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-thread-row="th-2"]')!.click());
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value).toBe("");
    setInput(host.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')!, "th-2 임시 초안");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-thread-row="th-1"]')!.click());
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value).toBe("th-1 임시 초안");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="composer-send"]')!.click());
    expect(postMessageMock).toHaveBeenCalledWith("co-1", "ch-1", "th-1", { body: "th-1 임시 초안", actionKind: "message", targetAgentId: null });
    expect(localStorage.getItem("paperwork.collab.draft.th-1")).toBeNull();
    expect(localStorage.getItem("paperwork.collab.draft.th-2")).toBe("th-2 임시 초안");
  });

  it("enforces zero raw hex literals and zero slate-* classes across all 4 Track 4 UI files", () => {
    const files = [
      "components/CommentThread.tsx",
      "components/comment-thread/CommentThreadSearchBar.tsx",
      "components/MissionGovernanceThreadPanel.tsx",
      "pages/CollabChannels.tsx",
    ];
    for (const rel of files) {
      const content = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", rel), "utf8");
      expect(content, `${rel} raw hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(content, `${rel} slate-*`).not.toMatch(/\bslate-/);
    }
  });
});
