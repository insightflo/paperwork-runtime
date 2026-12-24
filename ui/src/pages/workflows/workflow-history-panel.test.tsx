// ui/src/pages/workflows/workflow-history-panel.test.tsx
//
// [S7-1 U3] 정의 이력 패널 + 편집 테이블 복원 통합 계약(승인 항목 4·5).
//   패널(workflow-history-panel): 늦은 로드, 순서·라벨·행위자 폴백, 최신 행 버튼 없음, 복원이
//   표시된 최신 리비전 id 를 한 번만 보내고 목록을 다시 불러온다, 거부 코드별 문구와 409 재로드,
//   뷰어는 버튼 없음, 요청 중 워크플로 전환 시 아무 것도 바뀌지 않는다.
//   테이블(workflow-definitions-table): 복원 후 편집기가 복원된 값을 담고 저장이 그 값을 보낸다,
//   복원 시작 전에 이미 실행 중이던 갱신이 옛 행을 가져오면 그 행은 취하지 않는다(U2 조정),
//   갱신 실패 시 저장이 잠긴 채 안내가 남는다, 보관→활성은 기존 행 변경 동작을 따르고 안내를
//   남긴다, 갈아탔다 돌아오면 옛 잠금이 남지 않는다.

// @vitest-environment jsdom

import { act, useState, type ContextType, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CompanyContext } from "../../context/CompanyContext.js";
import type { WorkflowOverviewData } from "./workflow-page-types.js";
import { WorkflowHistoryPanel } from "./workflow-history-panel.js";
import { DefinitionsTable } from "./workflow-definitions-table.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 표(테이블) 테스트 범위 밖 자식: 마운트 시 fetch 하는 웹훅 패널과 자체 폼 컨트롤을 렌더하는
// 스텝 워크스페이스는 고정한다(WorkflowSubcomponentsA11y 와 같은 고정 방식).
vi.mock("./workflow-webhook-panel.js", () => ({ WorkflowWebhookPanel: () => null }));
vi.mock("./step-workspace-editor.js", () => ({ GraphModeTabs: () => null, StepWorkspaceEditor: () => null }));

const unhandled: unknown[] = [];
const rejectionListener = (reason: unknown) => { unhandled.push(reason); };
beforeAll(() => { process.on("unhandledRejection", rejectionListener); });
afterAll(() => { process.off("unhandledRejection", rejectionListener); });

type FetchCall = { url: string; init?: RequestInit; resolve: (r: Response) => void; reject: (e: unknown) => void };

function jsonResponse(body: unknown, status = 200) {
  return ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
}

function stubFetch() {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn((url: string | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => { calls.push({ url: String(url), init, resolve, reject }); }));
  vi.stubGlobal("fetch", fetchMock);
  const isListGet = (call: FetchCall) => call.url.includes("/workflows/wf-1/revisions") && call.init?.method === undefined;
  const isRestorePost = (call: FetchCall) => call.init?.method === "POST" && call.url.includes("/restore");
  const isAgents = (call: FetchCall) => call.url.includes("/companies/company-1/agents");
  const isMembers = (call: FetchCall) => call.url.includes("/companies/company-1/members");
  const isPatch = (call: FetchCall) => call.init?.method === "PATCH";
  const listGets = () => calls.filter(isListGet);
  const restorePosts = () => calls.filter(isRestorePost);
  return { calls, isListGet, isRestorePost, isAgents, isMembers, isPatch, listGets, restorePosts };
}

async function resolveCall(call: FetchCall, body: unknown, status = 200): Promise<void> {
  await act(async () => { call.resolve(jsonResponse(body, status)); });
}

type PanelCompanyContextValue = NonNullable<ContextType<typeof CompanyContext>>;

function companyValue(canWrite: boolean, companyId = "company-1"): PanelCompanyContextValue {
  return { canWrite, selectedCompanyId: companyId } as unknown as PanelCompanyContextValue;
}

async function mountTree(node: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  let current = node;
  await act(async () => { root.render(current); });
  return {
    container,
    async rerender(next: ReactElement) { current = next; await act(async () => { root.render(next); }); },
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
    text: () => container.textContent ?? "",
  };
}

function buttonByLabel(root: HTMLElement, label: string, exact = false): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].filter((button) => {
    const text = button.getAttribute("aria-label")?.trim() || button.textContent?.trim() || "";
    return exact ? text === label : text.includes(label);
  });
  expect(found.length, `button "${label}" not found (${found.length})`).toBeGreaterThan(0);
  return found[0]!;
}

async function click(root: HTMLElement, label: string, exact = false): Promise<void> {
  const button = buttonByLabel(root, label, exact);
  expect(button.disabled, `button "${label}" must be enabled`).toBe(false);
  await act(async () => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

const REVISIONS = [
  {
    id: "rev-3", number: 3, source: "update", restoredFromRevisionId: null,
    changedKeys: ["name", "steps_json", "unknown_field"], actorAgentId: "agent-1", actorUserId: null,
    createdAt: "2026-01-03T00:00:00.000Z",
  },
  {
    id: "rev-2", number: 2, source: "restore", restoredFromRevisionId: "rev-1",
    changedKeys: [], actorAgentId: null, actorUserId: "user-1",
    createdAt: "2026-01-02T00:00:00.000Z",
  },
  {
    id: "rev-1", number: 1, source: "create", restoredFromRevisionId: null,
    changedKeys: null, actorAgentId: null, actorUserId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
];

const AGENTS = [{ id: "agent-1", name: "Rocket", companyId: "company-1" }];
const MEMBERS = [{ userId: "user-1", user: { id: "user-1", name: "Board User" } }];

const panelNode = (props: Partial<Parameters<typeof WorkflowHistoryPanel>[0]> = {}, canWrite = true) => (
  <CompanyContext.Provider value={companyValue(canWrite)}>
    <WorkflowHistoryPanel workflowId="wf-1" {...props} />
  </CompanyContext.Provider>
);

async function openPanel(
  io: ReturnType<typeof stubFetch>,
  props: Partial<Parameters<typeof WorkflowHistoryPanel>[0]> = {},
): Promise<Awaited<ReturnType<typeof mountTree>>> {
  const mounted = await mountTree(panelNode(props));
  await click(mounted.container, "펼치기");
  expect(io.listGets()).toHaveLength(1);
  await resolveCall(io.listGets()[0]!, REVISIONS);
  await act(async () => {});
  return mounted;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  try {
    expect(unhandled, "rejections must be handled").toEqual([]);
  } finally {
    unhandled.length = 0;
  }
});

describe("WorkflowHistoryPanel — list behaviour (acceptance 4)", () => {
  it("loads the list only when opened", async () => {
    const io = stubFetch();
    const mounted = await mountTree(panelNode());
    expect(io.calls).toHaveLength(0);
    expect(mounted.text()).toContain("버전 이력");
    await click(mounted.container, "펼치기");
    expect(io.listGets()).toHaveLength(1);
    await resolveCall(io.listGets()[0]!, REVISIONS);
    await act(async () => {});
    expect(mounted.text()).toContain("현재 버전");
    await mounted.unmount();
  });

  it("shows order, Korean labels with raw-key fallback, actor fallback and the current marker", async () => {
    const io = stubFetch();
    const mounted = await mountTree(panelNode());
    await click(mounted.container, "펼치기");
    await resolveCall(io.listGets()[0]!, REVISIONS);
    await resolveCall(io.calls.find(io.isAgents)!, AGENTS);
    await resolveCall(io.calls.find(io.isMembers)!, MEMBERS);
    await act(async () => {});

    const text = mounted.text();
    // 순서: 최신(number 내림차순)이 먼저다.
    expect(text.indexOf("Rocket")).toBeLessThan(text.indexOf("Board User"));
    expect(text.indexOf("Board User")).toBeLessThan(text.indexOf("기록 없음"));
    // 최신 행 표시.
    expect(text).toContain("현재 버전");
    // 종류 라벨: 수정·복원(근거 리비전 번호 포함)·생성.
    expect(text).toContain("수정");
    expect(text).toContain("복원 (1번에서)");
    expect(text).toContain("생성");
    // 변경 필드: 짧은 한국어 라벨 + 알 수 없는 키는 원문 그대로. 빈 목록은 없음.
    expect(text).toContain("이름");
    expect(text).toContain("단계");
    expect(text).toContain("unknown_field");
    expect(text).toContain("없음");
    // 행위자: 에이전트 이름, 사용자 이름, 둘 다 비면 기록 없음.
    expect(text).toContain("Rocket");
    expect(text).toContain("Board User");
    expect(text).toContain("기록 없음");
    await mounted.unmount();
  });

  it("falls back to 에이전트/사용자 when name lists cannot be loaded", async () => {
    const io = stubFetch();
    const mounted = await mountTree(panelNode());
    await click(mounted.container, "펼치기");
    await resolveCall(io.listGets()[0]!, REVISIONS);
    await resolveCall(io.calls.find(io.isAgents)!, { error: "agents-down" }, 500);
    await resolveCall(io.calls.find(io.isMembers)!, { error: "members-down" }, 500);
    await act(async () => {});
    const text = mounted.text();
    expect(text).toContain("에이전트");
    expect(text).toContain("사용자");
    expect(text).toContain("기록 없음");
    // 목록 자체는 계속 동작한다.
    expect(text).toContain("현재 버전");
    await mounted.unmount();
  });

  it("shows loading, empty and error states with a retry button", async () => {
    const io = stubFetch();
    const mounted = await mountTree(panelNode());
    await click(mounted.container, "펼치기");
    expect(mounted.text()).toContain("이력을 불러오는 중");
    await resolveCall(io.listGets()[0]!, { error: "list-down" }, 500);
    await act(async () => {});
    expect(mounted.text()).toContain("이력 로드 실패");
    await click(mounted.container, "다시 시도");
    expect(io.listGets()).toHaveLength(2);
    await resolveCall(io.listGets()[1]!, []);
    await act(async () => {});
    expect(mounted.text()).toContain("기록된 버전이 없습니다.");
    await mounted.unmount();
  });

  it("the newest row has no restore button and older rows do", async () => {
    const io = stubFetch();
    const mounted = await openPanel(io);
    const restoreButtons = [...mounted.container.querySelectorAll('button[aria-label^="리비전"]')];
    expect(restoreButtons).toHaveLength(2);
    expect(restoreButtons.map((button) => button.getAttribute("aria-label"))).toEqual(["리비전 2 복원", "리비전 1 복원"]);
    await mounted.unmount();
  });

  it("restore sends the newest revision id once, closes the dialog and reloads the list", async () => {
    const io = stubFetch();
    const onRestoreSubmitted = vi.fn();
    const onRestored = vi.fn();
    const onRestoreRefused = vi.fn();
    const mounted = await openPanel(io, { onRestoreSubmitted, onRestored, onRestoreRefused });
    await resolveCall(io.calls.find(io.isAgents)!, AGENTS);
    await resolveCall(io.calls.find(io.isMembers)!, MEMBERS);

    await click(mounted.container, "리비전 1 복원", true);
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("1번 버전으로 되돌립니다.");
    expect(dialog.textContent).toContain("이름, 단계, 일정, 실행 한도, 상태가 이 버전의 값으로 복원됩니다.");
    expect(dialog.textContent).toContain("저장하지 않은 편집 내용은 사라집니다.");
    expect(dialog.textContent).toContain("이미 실행 중인 작업은 영향을 받지 않습니다.");
    expect(io.restorePosts()).toHaveLength(0);

    // 확인 두 번 클릭 — 실행 중 두 번째 클릭은 아무 것도 보내지 않는다.
    const confirm = buttonByLabel(dialog, "복원", true);
    await act(async () => { confirm.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => { confirm.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(io.restorePosts()).toHaveLength(1);
    expect(onRestoreSubmitted).toHaveBeenCalledTimes(1);

    const post = io.restorePosts()[0]!;
    expect(post.url).toContain("/workflows/wf-1/revisions/rev-1/restore");
    expect(JSON.parse(String(post.init!.body))).toEqual({ expectedLatestRevisionId: "rev-3" });

    await resolveCall(post, { id: "wf-1", name: "복원된 이름", status: "active" });
    await act(async () => {});
    expect(onRestored).toHaveBeenCalledWith({ workflowId: "wf-1", name: "복원된 이름", status: "active" });
    expect(onRestoreRefused).not.toHaveBeenCalled();
    // 대화상자는 닫히고 목록이 다시 로드된다.
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(io.listGets()).toHaveLength(2);
    await resolveCall(io.listGets()[1]!, REVISIONS);
    await act(async () => {});
    await mounted.unmount();
  });

  it("cancel closes the dialog without a request", async () => {
    const io = stubFetch();
    const onRestoreSubmitted = vi.fn();
    const mounted = await openPanel(io);
    await click(mounted.container, "리비전 1 복원", true);
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    await click(dialog, "취소", true);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(io.restorePosts()).toHaveLength(0);
    expect(onRestoreSubmitted).not.toHaveBeenCalled();
    await mounted.unmount();
  });
});

describe("WorkflowHistoryPanel — restore refusals (acceptance 4)", () => {
  const cases: Array<{ name: string; status: number; body: unknown; expectText: string }> = [
    {
      name: "outdated view (409)",
      status: 409,
      body: { error: "workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one", details: { code: "workflow_definition_restore_outdated_view" } },
      expectText: "최신 버전이 바뀌었습니다. 목록을 다시 불러와 주세요.",
    },
    {
      name: "archived status (409)",
      status: 409,
      body: { error: "workflow_definition_restore_archived_status: archiving a definition goes through the archive guard", details: { code: "workflow_definition_restore_archived_status" } },
      expectText: "이 버전은 보관 상태입니다. 보관은 별도의 보관 절차로만 적용됩니다.",
    },
    {
      name: "masked value missing (422) names the fields, never a value",
      status: 422,
      body: {
        error: "workflow_definition_restore_masked_value_missing",
        details: { code: "workflow_definition_restore_masked_value_missing", fields: ['legacy_metadata.graphFlowEnvVariables[name="TOKEN"]'] },
      },
      expectText: '되돌리려는 버전에 현재 값이 없는 비밀값이 있습니다: legacy_metadata.graphFlowEnvVariables[name="TOKEN"]',
    },
    {
      name: "missing reference (422)",
      status: 422,
      body: { error: "workflow_definition_restore_missing_reference", details: { code: "workflow_definition_restore_missing_reference", fields: ["project_id", "mission_id"] } },
      expectText: "이 버전이 참조하는 항목이 이미 없습니다: project_id, mission_id",
    },
    {
      name: "source not allowed (409)",
      status: 409,
      body: { error: "workflow_definition_restore_source_not_allowed: paqo", details: { code: "workflow_definition_restore_source_not_allowed" } },
      expectText: "이 종류의 워크플로 정의는 되돌릴 수 없습니다.",
    },
    {
      name: "target not found with code (404)",
      status: 404,
      body: { error: "workflow_definition_restore_target_not_found", details: { code: "workflow_definition_restore_target_not_found" } },
      expectText: "워크플로 또는 버전을 찾을 수 없습니다.",
    },
    {
      name: "route 404 without code is treated as target not found",
      status: 404,
      body: { error: "Workflow definition not found" },
      expectText: "워크플로 또는 버전을 찾을 수 없습니다.",
    },
    {
      name: "403 has no code and is told by its status alone",
      status: 403,
      body: { error: "Write access required" },
      expectText: "이 작업은 쓰기 권한이 필요합니다.",
    },
    {
      name: "anything else shows a general message",
      status: 500,
      body: { error: "Internal server error" },
      expectText: "복원에 실패했습니다. 잠시 후 다시 시도해 주세요.",
    },
  ];

  it.each(cases)("refusal $name shows its own Korean text and refuses", async ({ status, body, expectText }) => {
    const io = stubFetch();
    const onRestoreRefused = vi.fn();
    const onRestored = vi.fn();
    const mounted = await openPanel(io, { onRestored, onRestoreRefused });
    await click(mounted.container, "리비전 1 복원", true);
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    await click(dialog, "복원", true);
    await resolveCall(io.restorePosts()[0]!, body, status);
    await act(async () => {});

    const dialogAfter = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialogAfter.textContent).toContain(expectText);
    expect(onRestoreRefused).toHaveBeenCalledTimes(1);
    expect(onRestored).not.toHaveBeenCalled();
    await mounted.unmount();
  });

  it("the 409 outdated view offers a reload button that reloads the list and closes the dialog", async () => {
    const io = stubFetch();
    const mounted = await openPanel(io);
    await click(mounted.container, "리비전 1 복원", true);
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    await click(dialog, "복원", true);
    await resolveCall(io.restorePosts()[0]!, {
      error: "workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one",
      details: { code: "workflow_definition_restore_outdated_view" },
    }, 409);
    await act(async () => {});

    await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "목록 다시 불러오기");
    expect(io.listGets()).toHaveLength(2);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await resolveCall(io.listGets()[1]!, REVISIONS);
    await act(async () => {});
    await mounted.unmount();
  });
});

describe("WorkflowHistoryPanel — access and identity (acceptance 4)", () => {
  it("a viewer without write access sees the list but no restore button", async () => {
    const io = stubFetch();
    const mounted = await mountTree(panelNode({}, false));
    await click(mounted.container, "펼치기");
    await resolveCall(io.listGets()[0]!, REVISIONS);
    await act(async () => {});
    expect(mounted.text()).toContain("현재 버전");
    expect(mounted.container.querySelectorAll('button[aria-label^="리비전"]')).toHaveLength(0);
    await mounted.unmount();
  });

  it("an answer arriving after the workflow was switched changes nothing", async () => {
    const io = stubFetch();
    const onRestored = vi.fn();
    const onRestoreRefused = vi.fn();
    const mounted = await openPanel(io);
    await click(mounted.container, "리비전 1 복원", true);
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    await click(dialog, "복원", true);
    expect(io.restorePosts()).toHaveLength(1);

    // 워크플로 전환 — 셸의 key 마운트와 같은 방식으로 재마운트한다.
    await mounted.rerender(
      <CompanyContext.Provider value={companyValue(true)}>
        <WorkflowHistoryPanel key="wf-2" workflowId="wf-2" onRestored={onRestored} onRestoreRefused={onRestoreRefused} />
      </CompanyContext.Provider>,
    );
    await resolveCall(io.restorePosts()[0]!, { id: "wf-1", name: "늦은 답", status: "active" });
    await act(async () => {});
    expect(onRestored).not.toHaveBeenCalled();
    expect(onRestoreRefused).not.toHaveBeenCalled();
    // 새 인스턴스는 닫힌 상태로 다시 시작한다 — 대화상자도 오류도 없다.
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mounted.text()).not.toContain("늦은 답");
    expect(io.calls.filter((call) => call.url.includes("/workflows/wf-2/revisions"))).toHaveLength(0);
    await mounted.unmount();
  });
});

type WorkflowRow = WorkflowOverviewData["workflows"][number];

function workflowRow(overrides: Record<string, unknown> = {}): WorkflowRow {
  return {
    id: "wf-1",
    name: "이전 이름",
    description: "",
    status: "active",
    triggerLabels: [],
    labelIds: [],
    steps: [],
    legacyMetadata: {},
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as unknown as WorkflowRow;
}

type RefreshCall = { resolve: (rows: WorkflowRow[] | null, error?: Error) => void };

function createTableHarness(initialWorkflows: WorkflowRow[]) {
  const refreshCalls: RefreshCall[] = [];
  let setWorkflowsExternal: ((rows: WorkflowRow[]) => void) | null = null;
  const refreshOverview = vi.fn(() => new Promise<void>((resolve, reject) => {
    refreshCalls.push({
      resolve: (rows, error) => {
        if (rows) setWorkflowsExternal?.(rows);
        if (error) reject(error);
        else resolve();
      },
    });
  }));
  function Harness(): ReactElement {
    const [workflows, setWorkflows] = useState<WorkflowRow[]>(initialWorkflows);
    setWorkflowsExternal = setWorkflows;
    return (
      <CompanyContext.Provider value={companyValue(true)}>
        <DefinitionsTable
          workflows={workflows}
          companyId="company-1"
          refreshOverview={refreshOverview}
          projects={[]}
          labels={[]}
          refreshLabels={async () => []}
          activeRuns={[]}
          recentRuns={[]}
          onManualRunStarted={() => {}}
          highlightedRunId={null}
          onAbortRun={() => {}}
          navigatorSearch=""
          availableTools={[]}
          availableToolGrants={[]}
        />
      </CompanyContext.Provider>
    );
  }
  return { refreshOverview, refreshCalls, Harness };
}

const TABLE_REVISIONS = [
  { id: "rev-2", number: 2, source: "update", restoredFromRevisionId: null, changedKeys: ["name"], actorAgentId: null, actorUserId: null, createdAt: "2026-01-02T00:00:00.000Z" },
  { id: "rev-1", number: 1, source: "create", restoredFromRevisionId: null, changedKeys: null, actorAgentId: null, actorUserId: null, createdAt: "2026-01-01T00:00:00.000Z" },
];

async function driveTableRestore(
  io: ReturnType<typeof stubFetch>,
  mounted: { container: HTMLElement },
  postBody: { status?: number; body?: unknown } = {},
): Promise<FetchCall> {
  await click(mounted.container, "펼치기");
  await resolveCall(io.listGets()[0]!, TABLE_REVISIONS);
  await act(async () => {});
  await click(mounted.container, "리비전 1 복원", true);
  const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
  await click(dialog, "복원", true);
  const post = io.restorePosts()[0]!;
  await resolveCall(post, postBody.body ?? { id: "wf-1", name: "복원된 이름", status: "active" }, postBody.status ?? 200);
  await act(async () => {});
  return post;
}

function editorNameValue(container: HTMLElement): string {
  const input = container.querySelector('input[aria-label="Workflow name"]') as HTMLInputElement | null;
  expect(input, "editor name input not found").toBeDefined();
  return input!.value;
}

function saveButton(container: HTMLElement): HTMLButtonElement {
  return buttonByLabel(container, "Save", true);
}

describe("DefinitionsTable — restore integration (acceptance 5)", () => {
  it("after a restore the editor holds the restored values and a save sends those", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("이전 이름");

    await driveTableRestore(io, mounted);
    // 갱신 조정(U2) — 복원 호출 뒤에 요청된 로드가 새 행(새 updatedAt)을 가져온다.
    expect(harness.refreshCalls).toHaveLength(1);
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow({ name: "복원된 이름", updatedAt: "2026-01-05T00:00:00.000Z" })]); });
    await act(async () => {});

    expect(editorNameValue(mounted.container)).toBe("복원된 이름");
    expect(mounted.text()).toContain("복원되었습니다.");
    // 초안이 채워진 뒤에야 저장이 풀린다.
    expect(saveButton(mounted.container).disabled).toBe(false);

    await click(mounted.container, "Save", true);
    const patch = io.calls.find(io.isPatch)!;
    const patchBody = JSON.parse(String(patch.init!.body)) as Record<string, unknown>;
    expect(patchBody.name).toBe("복원된 이름");
    expect(patchBody.name).not.toBe("이전 이름");
    await resolveCall(patch, { id: "wf-1", name: "복원된 이름", status: "active" });
    await act(async () => {});
    await act(async () => { harness.refreshCalls[1]!.resolve([workflowRow({ name: "복원된 이름", updatedAt: "2026-01-05T00:00:00.000Z" })]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");
    // 저장 후 열려 있는 이력 목록은 다시 로드된다.
    expect(io.listGets().length).toBeGreaterThanOrEqual(2);
    await mounted.unmount();
  });

  it("a refresh already running when the restore began that brings the old row is not taken", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    // 복원 전에 이미 실행 중인 갱신(예: 컨트롤 바 갱신 버튼).
    const earlyRefresh = harness.refreshOverview();
    expect(harness.refreshCalls).toHaveLength(1);

    await driveTableRestore(io, mounted);
    // 복원의 갱신 호출은 이미 실행 중인 것을 기다린 뒤 한 번 더 로드한다(U2).
    expect(harness.refreshCalls).toHaveLength(2);
    // 저장은 클릭부터 초안이 채워질 때까지 잠겨 있다.
    expect(saveButton(mounted.container).disabled).toBe(true);

    // 이미 실행 중이던 갱신이 "옛 행"(복원 전 updatedAt)을 가져온다 — 취하지 않는다.
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow()]); });
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("이전 이름");
    expect(saveButton(mounted.container).disabled).toBe(true);

    // 후속 로드가 복원 이후의 새 행을 가져온다 — 이 행만 초안에 들어간다.
    await act(async () => { harness.refreshCalls[1]!.resolve([workflowRow({ name: "복원된 이름", updatedAt: "2026-01-05T00:00:00.000Z" })]); });
    await act(async () => {});
    await earlyRefresh;
    expect(editorNameValue(mounted.container)).toBe("복원된 이름");
    expect(mounted.text()).toContain("복원되었습니다.");
    expect(saveButton(mounted.container).disabled).toBe(false);
    await mounted.unmount();
  });

  it("a failed refresh leaves saving locked with the notice, and no old lock remains after leaving", async () => {
    const io = stubFetch();
    const harness = createTableHarness([
      workflowRow(),
      workflowRow({ id: "wf-2", name: "다른 워크플로", updatedAt: "2026-01-01T00:00:00.000Z" }),
    ]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    await driveTableRestore(io, mounted);
    await act(async () => { harness.refreshCalls[0]!.resolve(null, new Error("network down")); });
    await act(async () => {});

    expect(mounted.text()).toContain("복원은 성공했습니다");
    expect(mounted.text()).toContain("다시 불러와 주세요");
    expect(saveButton(mounted.container).disabled).toBe(true);

    // 갈아탔다가 돌아오면 옛 잠금이 남지 않는다 — 레일을 펼치고 다른 워크플로로 갈아탄다.
    await click(mounted.container, "Expand sidebar");
    await click(mounted.container, "다른 워크플로");
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("다른 워크플로");
    expect(saveButton(mounted.container).disabled).toBe(false);
    await click(mounted.container, "이전 이름");
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("이전 이름");
    expect(saveButton(mounted.container).disabled).toBe(false);
    await mounted.unmount();
  });

  it("archived to active follows the existing row change and shows the notice", async () => {
    const io = stubFetch();
    const harness = createTableHarness([
      workflowRow({ status: "archived" }),
      workflowRow({ id: "wf-2", name: "남은 보관 워크플로", status: "archived", updatedAt: "2026-01-01T00:00:00.000Z" }),
    ]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("이전 이름");

    await driveTableRestore(io, mounted, { body: { id: "wf-1", name: "복원된 이름", status: "active" } });
    // 복원된 상태(active)가 보관 목록 밖으로 옮긴다 — wf-1 은 새 목록에 없다.
    await act(async () => {
      harness.refreshCalls[0]!.resolve([workflowRow({ id: "wf-2", name: "남은 보관 워크플로", status: "archived", updatedAt: "2026-01-01T00:00:00.000Z" })]);
    });
    await act(async () => {});

    // 기존 동작: 편집기는 목록의 첫 행으로 이동한다.
    expect(editorNameValue(mounted.container)).toBe("남은 보관 워크플로");
    expect(mounted.text()).toContain("복원이 완료되어 활성 목록으로 이동했습니다");
    // 남은 잠금도 없다.
    expect(saveButton(mounted.container).disabled).toBe(false);
    await mounted.unmount();
  });

  it("a refused restore unlocks saving and keeps the old draft", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    await driveTableRestore(io, mounted, {
      status: 409,
      body: {
        error: "workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one",
        details: { code: "workflow_definition_restore_outdated_view" },
      },
    });
    await act(async () => {});
    // 거절 — 저장 잠금은 풀리고 갱신도 일어나지 않는다.
    expect(saveButton(mounted.container).disabled).toBe(false);
    expect(harness.refreshOverview).toHaveBeenCalledTimes(0);
    expect(editorNameValue(mounted.container)).toBe("이전 이름");
    // 거절 문구는 대화상자 안에 있다.
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("최신 버전이 바뀌었습니다");
    await mounted.unmount();
  });
});
