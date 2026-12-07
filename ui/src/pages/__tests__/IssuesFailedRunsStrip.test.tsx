// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeartbeatRunAttentionItem } from "@paperwork/shared";
import { Issues, selectWorkFailedRuns, WORK_FAILED_RUN_PREVIEW_LIMIT } from "../Issues";

const api = vi.hoisted(() => ({
  agentsList: vi.fn(),
  attention: vi.fn(),
  issuesList: vi.fn(),
  liveRuns: vi.fn(),
  projectsList: vi.fn(),
  setBreadcrumbs: vi.fn(),
  updateIssue: vi.fn(),
}));

vi.mock("../../api/agents", () => ({ agentsApi: { list: api.agentsList } }));
vi.mock("../../api/heartbeats", () => ({
  heartbeatsApi: { attention: api.attention, liveRunsForCompany: api.liveRuns },
}));
vi.mock("../../api/issues", () => ({
  ACTIVE_ISSUE_STATUS_FILTER: "backlog,todo,in_progress,in_review,blocked",
  issuesApi: { list: api.issuesList, update: api.updateIssue },
}));
vi.mock("../../api/projects", () => ({ projectsApi: { list: api.projectsList } }));
vi.mock("../../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: api.setBreadcrumbs }),
}));
vi.mock("../../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", canWrite: true, currentRole: "owner" }),
}));
vi.mock("../../components/IssuesList", () => ({
  IssuesList: () => <div data-testid="issues-list" />,
}));

function attentionItem(
  status: HeartbeatRunAttentionItem["status"],
  runId: string,
  createdAt: string,
  error: string | null = null,
): HeartbeatRunAttentionItem {
  return {
    runId,
    agentId: `agent-${runId}`,
    status,
    issueId: null,
    createdAt: new Date(createdAt),
    error,
    errorCode: null,
  };
}

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  api.agentsList.mockResolvedValue([]);
  api.issuesList.mockResolvedValue([]);
  api.liveRuns.mockResolvedValue([]);
  api.projectsList.mockResolvedValue([]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
});

async function renderIssuesPage() {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/issues"]}>
        <Issues />
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}

describe("selectWorkFailedRuns", () => {
  it("returns an empty list when there are no attention items", () => {
    expect(selectWorkFailedRuns([])).toEqual([]);
    expect(selectWorkFailedRuns(undefined)).toEqual([]);
  });

  it("surfaces only failed and timed_out runs with formatted inspection links", () => {
    const rows = selectWorkFailedRuns([
      attentionItem("cancelled", "run-cancelled", "2026-01-04T00:00:00.000Z"),
      attentionItem("failed", "run-failed", "2026-01-02T00:00:00.000Z", "first line\nsecond line"),
      attentionItem("timed_out", "run-timeout", "2026-01-03T00:00:00.000Z"),
      attentionItem("succeeded", "run-succeeded", "2026-01-05T00:00:00.000Z"),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["run-timeout", "run-failed"]);
    expect(rows[0]).toMatchObject({
      href: "/agents/agent-run-timeout/runs/run-timeout",
      statusLabel: "시간 초과",
    });
    expect(rows[1]).toMatchObject({
      href: "/agents/agent-run-failed/runs/run-failed",
      statusLabel: "실패",
      detail: "first line",
    });
  });

  it("limits the Work preview to the three most recent failed runs", () => {
    const items = Array.from({ length: 5 }, (_, index) =>
      attentionItem("failed", `run-${index}`, `2026-01-0${index + 1}T00:00:00.000Z`),
    );

    const rows = selectWorkFailedRuns(items, WORK_FAILED_RUN_PREVIEW_LIMIT);

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.id)).toEqual(["run-4", "run-3", "run-2"]);
  });
});

describe("Issues failed-runs strip removal", () => {
  it("renders the work list without the retired noise strip or attention query", async () => {
    await renderIssuesPage();

    expect(host.querySelector('[data-testid="issues-list"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="work-failed-runs-strip"]')).toBeNull();
    expect(host.textContent).not.toContain("실패한 실행");
    expect(api.liveRuns).toHaveBeenCalled();
    expect(api.attention).not.toHaveBeenCalled();
  });
});
