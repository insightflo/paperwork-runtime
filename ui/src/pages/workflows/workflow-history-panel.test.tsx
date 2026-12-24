// ui/src/pages/workflows/workflow-history-panel.test.tsx
//
// [S7-1 U3] 정의 이력 패널 + 편집 테이블 복원 통합 계약(승인 항목 4·5).
//   패널(workflow-history-panel): 늦은 로드, 순서·라벨·행위자 폴백, 최신 행 버튼 없음, 복원이
//   표시된 최신 리비전 id 를 요청에 담아 한 번만 넘긴다, 거부 코드별 문구와 409 재로드,
//   뷰어는 버튼 없음, 요청 중 워크플로 전환 시 패널 상태는 바뀌지 않는다.
// [S7-1 R2] 복원은 하나의 모달 동작이다. 확인 대화상자가 클릭부터 복원된 행이 초안에 들어올
//   때까지 열려 있고 페이지를 막는다. 상태: 확인 / 진행(버튼 없음, "복원하는 중입니다",
//   Escape·오버레이 무시) / 거절(코드별 문구, 닫기 또는 목록 다시 불러오기) / 갱신 실패
//   ("복원은 성공했습니다. 화면을 갱신하지 못했습니다" + 이유 + "다시 시도" 는 갱신만 반복).
//   표(workflow-definitions-table)가 POST → 엄격 갱신 → 초안을 하나의 비동기 함수로 수행한다:
//   갱신은 데이터를 돌려주고 초안은 그 답의 행으로만 채워진다. 갱신이 실패해도 대화상자는
//   닫히지 않고 다시 시도는 갱신만 반복한다(POST 는 한 번). 저장이 실행 중이면 복원을 시작할
//   수 없고, 복원이 실행 중이면 저장 함수는 곧바로 돌아간다. 회사 전환은 표를 새로 마운트해
//   옛 동작을 죽인다(alive 검사). 복원된 상태가 목록을 벗어나면 기존의 첫 행 이동과 안내를
//   따르고, 안내는 자동 열림 뒤에도 살아남는다.

// @vitest-environment jsdom

import { act, useState, type ContextType, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CompanyContext } from "../../context/CompanyContext.js";
import { ApiError } from "../../api/client.js";
import type { WorkflowOverviewData } from "./workflow-page-types.js";
import { WorkflowHistoryPanel, type WorkflowHistoryRestoreOutcome } from "./workflow-history-panel.js";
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
  const isListGet = (call: FetchCall) => call.url.includes("/revisions") && call.init?.method === undefined;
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

async function forceClick(button: HTMLButtonElement): Promise<void> {
  await act(async () => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

function pressKey(target: Node, key: string, options: { shiftKey?: boolean; metaKey?: boolean } = {}): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
}

const REVISIONS = [
  { id: "rev-3", number: 3, source: "update", restoredFromRevisionId: null, changedKeys: ["name", "steps_json", "unknown_field"], actorAgentId: "agent-1", actorUserId: null, createdAt: "2026-01-03T00:00:00.000Z" },
  { id: "rev-2", number: 2, source: "restore", restoredFromRevisionId: "rev-1", changedKeys: [], actorAgentId: null, actorUserId: "user-1", createdAt: "2026-01-02T00:00:00.000Z" },
  { id: "rev-1", number: 1, source: "create", restoredFromRevisionId: null, changedKeys: null, actorAgentId: null, actorUserId: null, createdAt: "2026-01-01T00:00:00.000Z" },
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
    // 순서: 최신(number 내림차순)이 먼저다 — 최신 행 표시와 함께.
    expect(text.indexOf("Rocket")).toBeLessThan(text.indexOf("Board User"));
    expect(text.indexOf("Board User")).toBeLessThan(text.indexOf("기록 없음"));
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
});

describe("WorkflowHistoryPanel — the modal restore operation (acceptance 4, R2)", () => {
  it("restore passes the newest revision id to the table once; the dialog closes only when the operation is done", async () => {
    const io = stubFetch();
    let settleRun: ((outcome: WorkflowHistoryRestoreOutcome) => void) | null = null;
    const onRestoreRun = vi.fn(() => new Promise<WorkflowHistoryRestoreOutcome>((resolve) => { settleRun = resolve; }));
    const mounted = await openPanel(io, { onRestoreRun });
    await click(mounted.container, "리비전 1 복원", true);
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("1번 버전으로 되돌립니다.");
    expect(dialog.textContent).toContain("이름, 단계, 일정, 실행 한도, 상태가 이 버전의 값으로 복원됩니다.");
    expect(dialog.textContent).toContain("저장하지 않은 편집 내용은 사라집니다.");
    expect(dialog.textContent).toContain("이미 실행 중인 작업은 영향을 받지 않습니다.");
    expect(onRestoreRun).not.toHaveBeenCalled();

    // 확인 두 번 클릭 — 두 번째 클릭은 아무 것도 보내지 않는다(진행 상태에는 버튼이 없다).
    const confirm = buttonByLabel(dialog, "복원", true);
    await forceClick(confirm);
    await forceClick(confirm);
    expect(onRestoreRun).toHaveBeenCalledTimes(1);
    expect(onRestoreRun).toHaveBeenCalledWith({ workflowId: "wf-1", revisionId: "rev-1", expectedLatestRevisionId: "rev-3" });

    // 진행 상태 — 버튼이 없고 Escape·오버레이로 닫히지 않는다.
    const working = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(working.textContent).toContain("복원하는 중입니다");
    expect(working.querySelectorAll("button")).toHaveLength(0);
    pressKey(document, "Escape");
    working.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(mounted.container.querySelector('[role="dialog"]')).toBe(working);

    // 동작이 끝나야 대화상자가 닫히고 목록이 다시 로드된다.
    await act(async () => { settleRun?.({ kind: "restored" }); });
    await act(async () => {});
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(io.listGets()).toHaveLength(2);
    await resolveCall(io.listGets()[1]!, REVISIONS);
    await act(async () => {});
    await mounted.unmount();
  });

  it("cancel closes the dialog without a request", async () => {
    const io = stubFetch();
    const onRestoreRun = vi.fn();
    const mounted = await openPanel(io, { onRestoreRun });
    await click(mounted.container, "리비전 1 복원", true);
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    await click(dialog, "취소", true);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(onRestoreRun).not.toHaveBeenCalled();
    await mounted.unmount();
  });

  it("a refresh failure keeps the dialog open with only a refresh retry; the retry never repeats the restore", async () => {
    const io = stubFetch();
    const restored = { workflowId: "wf-1", name: "복원된 이름", status: "active" };
    const onRestoreRun = vi.fn(async (): Promise<WorkflowHistoryRestoreOutcome> =>
      ({ kind: "refresh-failed", message: "network down", restored }));
    const onRetryRefresh = vi.fn(async (): Promise<WorkflowHistoryRestoreOutcome> => ({ kind: "restored" }));
    const mounted = await openPanel(io, { onRestoreRun, onRetryRefresh });
    await click(mounted.container, "리비전 1 복원", true);
    await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
    await act(async () => {});

    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("복원은 성공했습니다. 화면을 갱신하지 못했습니다");
    expect(dialog.textContent).toContain("network down");
    // 닫는 방법은 다시 시도뿐이다 — 취소 버튼도 Escape 도 오버레이도 없다.
    expect([...dialog.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["다시 시도"]);
    pressKey(document, "Escape");
    dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(mounted.container.querySelector('[role="dialog"]')).toBe(dialog);

    // 다시 시도는 갱신만 반복한다 — 복원(POST)은 다시 실행되지 않는다.
    await click(dialog, "다시 시도", true);
    expect(onRetryRefresh).toHaveBeenCalledWith(restored);
    expect(onRestoreRun).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(io.listGets()).toHaveLength(2);
    await resolveCall(io.listGets()[1]!, REVISIONS);
    await act(async () => {});
    await mounted.unmount();
  });
});

describe("WorkflowHistoryPanel — restore refusals (acceptance 4)", () => {
  const cases: Array<{ name: string; status: number; body: unknown; expectText: string; buttons?: string[] }> = [
    { name: "outdated view (409)", status: 409, body: { error: "workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one", details: { code: "workflow_definition_restore_outdated_view" } }, expectText: "최신 버전이 바뀌었습니다. 목록을 다시 불러와 주세요.", buttons: ["닫기", "목록 다시 불러오기"] },
    { name: "archived status (409)", status: 409, body: { error: "workflow_definition_restore_archived_status: archiving a definition goes through the archive guard", details: { code: "workflow_definition_restore_archived_status" } }, expectText: "이 버전은 보관 상태입니다. 보관은 별도의 보관 절차로만 적용됩니다." },
    { name: "masked value missing (422) names the fields, never a value", status: 422, body: { error: "workflow_definition_restore_masked_value_missing", details: { code: "workflow_definition_restore_masked_value_missing", fields: ['legacy_metadata.graphFlowEnvVariables[name="TOKEN"]'] } }, expectText: '되돌리려는 버전에 현재 값이 없는 비밀값이 있습니다: legacy_metadata.graphFlowEnvVariables[name="TOKEN"]' },
    { name: "missing reference (422)", status: 422, body: { error: "workflow_definition_restore_missing_reference", details: { code: "workflow_definition_restore_missing_reference", fields: ["project_id", "mission_id"] } }, expectText: "이 버전이 참조하는 항목이 이미 없습니다: project_id, mission_id" },
    { name: "source not allowed (409)", status: 409, body: { error: "workflow_definition_restore_source_not_allowed: paqo", details: { code: "workflow_definition_restore_source_not_allowed" } }, expectText: "이 종류의 워크플로 정의는 되돌릴 수 없습니다." },
    { name: "target not found with code (404)", status: 404, body: { error: "workflow_definition_restore_target_not_found", details: { code: "workflow_definition_restore_target_not_found" } }, expectText: "워크플로 또는 버전을 찾을 수 없습니다." },
    { name: "route 404 without code is treated as target not found", status: 404, body: { error: "Workflow definition not found" }, expectText: "워크플로 또는 버전을 찾을 수 없습니다." },
    { name: "403 has no code and is told by its status alone", status: 403, body: { error: "Write access required" }, expectText: "이 작업은 쓰기 권한이 필요합니다." },
    { name: "anything else shows a general message", status: 500, body: { error: "Internal server error" }, expectText: "복원에 실패했습니다. 잠시 후 다시 시도해 주세요." },
  ];

  it.each(cases)("refusal $name shows its own Korean text in the refused state", async ({ status, body, expectText, buttons }) => {
    const io = stubFetch();
    const error = new ApiError(String((body as { error?: string }).error ?? "err"), status, body);
    const onRestoreRun = vi.fn(async (): Promise<WorkflowHistoryRestoreOutcome> => ({ kind: "refused", error }));
    const mounted = await openPanel(io, { onRestoreRun });
    await click(mounted.container, "리비전 1 복원", true);
    await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
    await act(async () => {});

    const dialogAfter = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialogAfter.textContent).toContain(expectText);
    // 거절 상태는 닫기(또는 409 의 경우 목록 다시 불러오기)로만 나간다.
    expect([...dialogAfter.querySelectorAll("button")].map((button) => button.textContent)).toEqual(buttons ?? ["닫기"]);
    expect(onRestoreRun).toHaveBeenCalledTimes(1);
    await mounted.unmount();
  });

  it("the 409 outdated view offers a reload button that reloads the list and closes the dialog", async () => {
    const io = stubFetch();
    const error = new ApiError("workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one", 409, { error: "workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one", details: { code: "workflow_definition_restore_outdated_view" } });
    const onRestoreRun = vi.fn(async (): Promise<WorkflowHistoryRestoreOutcome> => ({ kind: "refused", error }));
    const mounted = await openPanel(io, { onRestoreRun });
    await click(mounted.container, "리비전 1 복원", true);
    await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
    await act(async () => {});

    await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "목록 다시 불러오기");
    expect(io.listGets()).toHaveLength(2);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await resolveCall(io.listGets()[1]!, REVISIONS);
    await act(async () => {});
    await mounted.unmount();
  });
});

describe("WorkflowHistoryPanel — access, table actions and identity (acceptance 4, R2)", () => {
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

  it("an answer arriving after the workflow was switched changes no panel state", async () => {
    const io = stubFetch();
    let settleRun: ((outcome: WorkflowHistoryRestoreOutcome) => void) | null = null;
    const onRestoreRun = vi.fn(() => new Promise<WorkflowHistoryRestoreOutcome>((resolve) => { settleRun = resolve; }));
    const mounted = await openPanel(io, { onRestoreRun });
    await click(mounted.container, "리비전 1 복원", true);
    await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
    expect(onRestoreRun).toHaveBeenCalledTimes(1);

    // 워크플로 전환 — 셸의 key 마운트와 같은 방식으로 재마운트한다. 모달 대화상자가 페이지를
    // 막으므로 실제 UI 에서는 일어날 수 없는 강제 전환이다 — 그래도 패널 상태는 바뀌지 않는다.
    await mounted.rerender(
      <CompanyContext.Provider value={companyValue(true)}>
        <WorkflowHistoryPanel key="wf-2" workflowId="wf-2" />
      </CompanyContext.Provider>,
    );
    await act(async () => { settleRun?.({ kind: "restored" }); });
    await act(async () => {});
    // 새 인스턴스는 닫힌 상태로 다시 시작한다 — 늦은 답은 아무 패널 상태도 바꾸지 않는다.
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(mounted.text()).not.toContain("복원되었습니다");
    expect(io.calls.filter((call) => call.url.includes("/workflows/wf-2/revisions"))).toHaveLength(0);
    await mounted.unmount();
  });

  it("a table action in flight blocks the restore: the buttons are disabled and forced clicks send nothing", async () => {
    const io = stubFetch();
    const onRestoreRun = vi.fn();
    // 표 동작이 실행 중인 상태로 시작 — 행 복원 버튼이 막힌다.
    const mounted = await openPanel(io, { onRestoreRun, tableActionPending: true });
    const restoreButton = buttonByLabel(mounted.container, "리비전 1 복원", true);
    expect(restoreButton.disabled).toBe(true);
    await forceClick(restoreButton);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(onRestoreRun).not.toHaveBeenCalled();
    // 목록 자체는 계속 동작한다.
    expect(mounted.text()).toContain("현재 버전");

    // 대화상자가 열려 있는 상태에서 표 동작이 시작되면 확인 버튼이 막힌다.
    await mounted.rerender(panelNode({ onRestoreRun }));
    await click(mounted.container, "리비전 1 복원", true);
    await mounted.rerender(panelNode({ onRestoreRun, tableActionPending: true }));
    const confirm = buttonByLabel(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
    expect(confirm.disabled).toBe(true);
    await forceClick(confirm);
    expect(onRestoreRun).not.toHaveBeenCalled();
    expect(mounted.container.querySelector('[role="dialog"]')).toBeTruthy();
    await mounted.unmount();
  });

  it("actor names are cleared on a company change before the new ones load", async () => {
    const io = stubFetch();
    const mounted = await openPanel(io);
    await resolveCall(io.calls.find(io.isAgents)!, AGENTS);
    await resolveCall(io.calls.find(io.isMembers)!, MEMBERS);
    await act(async () => {});
    expect(mounted.text()).toContain("Rocket");
    expect(mounted.text()).toContain("Board User");

    // 같은 패널 인스턴스로 회사만 바꾼다(컨텍스트 값 교체) — 새 회사 요청은 대기 중.
    await mounted.rerender(
      <CompanyContext.Provider value={companyValue(true, "company-2")}>
        <WorkflowHistoryPanel workflowId="wf-1" />
      </CompanyContext.Provider>,
    );
    // 옛 회사의 행위자 이름은 보이지 않는다 — 행 폴백으로 내려간다.
    expect(mounted.text()).not.toContain("Rocket");
    expect(mounted.text()).not.toContain("Board User");
    expect(mounted.text()).toContain("에이전트");
    expect(mounted.text()).toContain("사용자");

    // 새 회사의 이름이 도착하면 그 이름이 보인다.
    await resolveCall(
      io.calls.find((call) => call.url.includes("/companies/company-2/agents"))!,
      [{ id: "agent-1", name: "Nova", companyId: "company-2" }],
    );
    await resolveCall(io.calls.find((call) => call.url.includes("/companies/company-2/members"))!, []);
    await act(async () => {});
    expect(mounted.text()).toContain("Nova");
    await mounted.unmount();
  });
});

describe("WorkflowHistoryPanel — the dialog blocks the page behind it (R2, gate 2)", () => {
  /** 프레임 뒤의 페이지 keydown 수신자 — useGraphEditorShortcuts(창 버블, Delete 로 단계 삭제)와
   *   CommandPalette(문서 버블, Cmd+K 로 열림)와 같은 위치·단계의 리스너를 재현한다. */
  function recordBehindKeydown(): { seen: string[]; dispose: () => void } {
    const seen: string[] = [];
    const onWindow = (event: KeyboardEvent) => { seen.push(`window:${event.key}`); };
    const onDocument = (event: KeyboardEvent) => { seen.push(`document:${event.key}`); };
    window.addEventListener("keydown", onWindow);
    document.addEventListener("keydown", onDocument);
    return { seen, dispose: () => { window.removeEventListener("keydown", onWindow); document.removeEventListener("keydown", onDocument); } };
  }

  it.each(["confirm", "working", "refused", "refresh-failed"] as const)(
    "Delete and Cmd+K behind the dialog change nothing in the $state state",
    async (state) => {
      const io = stubFetch();
      let settleRun: ((outcome: WorkflowHistoryRestoreOutcome) => void) | null = null;
      const onRestoreRun = vi.fn(() => new Promise<WorkflowHistoryRestoreOutcome>((resolve) => { settleRun = resolve; }));
      const mounted = await mountTree(panelNode({ onRestoreRun }));
      await click(mounted.container, "펼치기");
      await resolveCall(io.listGets()[0]!, REVISIONS);
      await act(async () => {});
      await click(mounted.container, "리비전 1 복원", true);
      if (state !== "confirm") {
        await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
        if (state === "refused") {
          const error = new ApiError("workflow_definition_restore_target_not_found", 404, { error: "x", details: { code: "workflow_definition_restore_target_not_found" } });
          await act(async () => { settleRun?.({ kind: "refused", error }); });
        } else if (state === "refresh-failed") {
          await act(async () => { settleRun?.({ kind: "refresh-failed", message: "down", restored: { workflowId: "wf-1", name: "복원된 이름", status: "active" } }); });
        }
      }
      const keys = recordBehindKeydown();
      try {
        const behind = document.createElement("button");
        behind.textContent = "뒤의 단추";
        document.body.appendChild(behind);
        pressKey(behind, "Delete");
        pressKey(document, "k", { metaKey: true });
        expect(keys.seen).toEqual([]);
        behind.remove();
        if (state === "working") {
          // 진행 상태의 Tab — 초점은 대화상자 안(버튼이 없으면 프레임 자체)에 머문다.
          pressKey(document, "Tab");
          const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
          expect(dialog.contains(document.activeElement)).toBe(true);
        }
      } finally {
        keys.dispose();
        await act(async () => { settleRun?.({ kind: "abandoned" }); });
        await mounted.unmount();
      }
    },
  );
});

type WorkflowRow = WorkflowOverviewData["workflows"][number];

function workflowRow(overrides: Record<string, unknown> = {}): WorkflowRow {
  return {
    id: "wf-1", name: "이전 이름", description: "", status: "active", triggerLabels: [], labelIds: [],
    steps: [], legacyMetadata: {}, updatedAt: "2026-01-01T00:00:00.000Z", ...overrides,
  } as unknown as WorkflowRow;
}

function restoredRow(): WorkflowRow {
  return workflowRow({ name: "복원된 이름", updatedAt: "2026-01-05T00:00:00.000Z" });
}

type RefreshCall = { resolve: (rows: WorkflowRow[] | null, error?: Error) => void };
type StrictCall = { resolve: (rows: WorkflowRow[]) => void; reject: (error: Error) => void };

function createTableHarness(initialWorkflows: WorkflowRow[]) {
  const refreshCalls: RefreshCall[] = [];
  const strictCalls: StrictCall[] = [];
  let setWorkflowsExternal: ((rows: WorkflowRow[]) => void) | null = null;
  const refreshOverview = vi.fn(() => new Promise<void>((resolve, reject) => {
    refreshCalls.push({ resolve: (rows, error) => { if (rows) setWorkflowsExternal?.(rows); if (error) reject(error); else resolve(); } });
  }));
  // [R2] 표의 복원 동작이 기다리는 엄격 갱신 — 페이지의 조정기와 같은 계약. 불러온 데이터를
  //   돌려주고(그 답의 행으로 초안을 채운다) 실패는 거절한다. 갱신 답은 prop 도 갱신한다.
  const refreshOverviewStrict = vi.fn((): Promise<WorkflowOverviewData | undefined> =>
    new Promise((resolve, reject) => {
      strictCalls.push({
        resolve: (rows) => { setWorkflowsExternal?.(rows); resolve({ workflows: rows, activeRuns: [], recentRuns: [], projects: [], labels: [] }); },
        reject,
      });
    }),
  );
  function Harness({ companyId: harnessCompanyId = "company-1" }: { companyId?: string } = {}): ReactElement {
    const [workflows, setWorkflows] = useState<WorkflowRow[]>(initialWorkflows);
    setWorkflowsExternal = setWorkflows;
    return (
      <CompanyContext.Provider value={companyValue(true, harnessCompanyId)}>
        {/* [R2 A2] 페이지가 회사별 key 로 표를 다시 마운트하는 것과 같다 — 회사 전환은 새 표다. */}
        <DefinitionsTable
          key={harnessCompanyId}
          workflows={workflows}
          companyId={harnessCompanyId}
          refreshOverview={refreshOverview}
          refreshOverviewStrict={refreshOverviewStrict}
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
  return { refreshOverview, refreshCalls, refreshOverviewStrict, strictCalls, Harness };
}

const TABLE_REVISIONS = [
  { id: "rev-2", number: 2, source: "update", restoredFromRevisionId: null, changedKeys: ["name"], actorAgentId: null, actorUserId: null, createdAt: "2026-01-02T00:00:00.000Z" },
  { id: "rev-1", number: 1, source: "create", restoredFromRevisionId: null, changedKeys: null, actorAgentId: null, actorUserId: null, createdAt: "2026-01-01T00:00:00.000Z" },
];

/** 펼치기 → 목록 로드 → 리비전 1 복원 확인까지 진행하고 POST 를 대기 중으로 둔다. */
async function startTableRestore(io: ReturnType<typeof stubFetch>, mounted: { container: HTMLElement }): Promise<void> {
  await click(mounted.container, "펼치기");
  await resolveCall(io.listGets()[io.listGets().length - 1]!, TABLE_REVISIONS);
  await act(async () => {});
  await click(mounted.container, "리비전 1 복원", true);
  await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
}

async function driveTableRestore(
  io: ReturnType<typeof stubFetch>,
  mounted: { container: HTMLElement },
  postBody: { status?: number; body?: unknown } = {},
): Promise<FetchCall> {
  await startTableRestore(io, mounted);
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

describe("DefinitionsTable — the restore operation (acceptance 5, R2)", () => {
  it("after a restore the editor holds the restored values and a save sends those", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("이전 이름");

    const post = await driveTableRestore(io, mounted);
    // 표가 보내는 POST — 목록에 표시된 최신 리비전 id 를 기대값으로 담는다.
    expect(post.url).toContain("/workflows/wf-1/revisions/rev-1/restore");
    expect(JSON.parse(String(post.init!.body))).toEqual({ expectedLatestRevisionId: "rev-2" });
    // POST 성공 — 갱신이 끝나고 복원된 행이 초안에 들어올 때까지 대화상자가 열려 있고 저장이 잠긴다.
    expect(mounted.container.querySelector('[role="dialog"]')).toBeTruthy();
    expect(saveButton(mounted.container).disabled).toBe(true);
    expect(harness.strictCalls).toHaveLength(1);
    await act(async () => { harness.strictCalls[0]!.resolve([restoredRow()]); });
    await act(async () => {});

    expect(editorNameValue(mounted.container)).toBe("복원된 이름");
    expect(mounted.text()).toContain("복원되었습니다.");
    expect(saveButton(mounted.container).disabled).toBe(false);
    // 대화상자가 닫히고 패널의 목록도 다시 로드된다.
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(io.listGets().length).toBeGreaterThanOrEqual(2);
    await resolveCall(io.listGets()[1]!, TABLE_REVISIONS);
    await act(async () => {});

    await click(mounted.container, "Save", true);
    const patch = io.calls.find(io.isPatch)!;
    expect(JSON.parse(String(patch.init!.body)).name).toBe("복원된 이름");
    await resolveCall(patch, { id: "wf-1", name: "복원된 이름", status: "active" });
    await act(async () => {});
    await act(async () => { harness.refreshCalls[0]!.resolve([restoredRow()]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");
    // 정상 저장 후 열려 있는 이력 목록은 다시 로드된다.
    expect(io.listGets().length).toBeGreaterThanOrEqual(3);
    await resolveCall(io.listGets()[io.listGets().length - 1]!, TABLE_REVISIONS);
    await act(async () => {});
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
    expect(saveButton(mounted.container).disabled).toBe(true);

    // 이미 실행 중이던 갱신이 "옛 행"(복원 전 updatedAt)을 가져온다 — 표의 동작은 그 행을 취하지 않는다.
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow()]); });
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("이전 이름");
    expect(saveButton(mounted.container).disabled).toBe(true);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeTruthy();

    // 동작의 엄격 갱신이 복원 이후의 새 행을 가져온다 — 이 답의 행만 초안에 들어간다.
    expect(harness.strictCalls).toHaveLength(1);
    await act(async () => { harness.strictCalls[0]!.resolve([restoredRow()]); });
    await act(async () => {});
    await earlyRefresh;
    expect(editorNameValue(mounted.container)).toBe("복원된 이름");
    expect(mounted.text()).toContain("복원되었습니다.");
    expect(saveButton(mounted.container).disabled).toBe(false);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await mounted.unmount();
  });

  it("a failed refresh keeps the dialog open; the retry repeats only the refresh and the draft ends restored", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    await driveTableRestore(io, mounted);
    await act(async () => { harness.strictCalls[0]!.reject(new Error("network down")); });
    await act(async () => {});

    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("복원은 성공했습니다. 화면을 갱신하지 못했습니다");
    expect(dialog.textContent).toContain("network down");
    // 닫는 방법은 다시 시도뿐이고, 저장도 잠긴 채다 — 강제 클릭도 PATCH 를 보내지 않는다.
    expect([...dialog.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["다시 시도"]);
    expect(saveButton(mounted.container).disabled).toBe(true);
    await forceClick(saveButton(mounted.container));
    expect(io.calls.find(io.isPatch)).toBeUndefined();

    // 다시 시도 — 갱신만 반복한다(POST 는 한 번뿐이다). 두 번 실패하고 세 번째에 성공한다.
    await click(dialog, "다시 시도", true);
    expect(harness.strictCalls).toHaveLength(2);
    await act(async () => { harness.strictCalls[1]!.reject(new Error("still down")); });
    await act(async () => {});
    const dialogAgain = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialogAgain.textContent).toContain("still down");
    expect(io.restorePosts()).toHaveLength(1);

    await click(dialogAgain, "다시 시도", true);
    expect(harness.strictCalls).toHaveLength(3);
    await act(async () => { harness.strictCalls[2]!.resolve([restoredRow()]); });
    await act(async () => {});
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(editorNameValue(mounted.container)).toBe("복원된 이름");
    expect(saveButton(mounted.container).disabled).toBe(false);

    await click(mounted.container, "Save", true);
    const patch = io.calls.find(io.isPatch)!;
    expect(JSON.parse(String(patch.init!.body)).name).toBe("복원된 이름");
    await resolveCall(patch, { id: "wf-1", name: "복원된 이름", status: "active" });
    await act(async () => {});
    await act(async () => { harness.refreshCalls[0]!.resolve([restoredRow()]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");
    expect(io.restorePosts()).toHaveLength(1);
    await mounted.unmount();
  });

  it("archived to active follows the existing row change and the notice survives the automatic opening of the first row", async () => {
    const io = stubFetch();
    const harness = createTableHarness([
      workflowRow({ status: "archived" }),
      workflowRow({ id: "wf-2", name: "남은 보관 워크플로", status: "archived", updatedAt: "2026-01-01T00:00:00.000Z" }),
    ]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("이전 이름");

    await driveTableRestore(io, mounted, { body: { id: "wf-1", name: "복원된 이름", status: "active" } });
    // 복원된 상태(active)가 보관 목록 밖으로 옮긴다 — 갱신 답에는 wf-1 이 없다.
    await act(async () => { harness.strictCalls[0]!.resolve([workflowRow({ id: "wf-2", name: "남은 보관 워크플로", status: "archived", updatedAt: "2026-01-01T00:00:00.000Z" })]); });
    await act(async () => {});

    // 기존 동작: 편집기는 목록의 첫 행으로 이동한다 — 안내는 자동 열림 뒤에도 최종 화면에 남는다.
    expect(editorNameValue(mounted.container)).toBe("남은 보관 워크플로");
    expect(mounted.text()).toContain("복원이 완료되어 활성 목록으로 이동했습니다");
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(saveButton(mounted.container).disabled).toBe(false);
    await mounted.unmount();
  });

  it("when the restored workflow leaves an empty list behind, the editor closes and the notice survives", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow({ status: "archived" })]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("이전 이름");

    await driveTableRestore(io, mounted, { body: { id: "wf-1", name: "복원된 이름", status: "active" } });
    await act(async () => { harness.strictCalls[0]!.resolve([]); });
    await act(async () => {});

    // 기존 동작: 목록이 비면 편집기가 닫힌다 — 안내는 빈 목록 화면에도 남는다.
    expect(mounted.container.querySelector('input[aria-label="Workflow name"]')).toBeNull();
    expect(mounted.text()).toContain("복원이 완료되어 활성 목록으로 이동했습니다");
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await mounted.unmount();
  });

  it("a refused restore unlocks saving, keeps the old draft and starts no refresh", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    await driveTableRestore(io, mounted, {
      status: 409,
      body: { error: "workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one", details: { code: "workflow_definition_restore_outdated_view" } },
    });
    await act(async () => {});
    // 거절 — 저장 잠금은 풀리고 갱신도 일어나지 않는다.
    expect(saveButton(mounted.container).disabled).toBe(false);
    expect(harness.strictCalls).toHaveLength(0);
    expect(editorNameValue(mounted.container)).toBe("이전 이름");
    // 거절 문구는 대화상자 안에 있고 닫기로 나간다.
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("최신 버전이 바뀌었습니다");
    await click(dialog, "닫기", true);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await mounted.unmount();
  });

  it("a save in flight blocks a restore (the restore buttons are refused while the PATCH runs)", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await click(mounted.container, "펼치기");
    await resolveCall(io.listGets()[0]!, TABLE_REVISIONS);
    await act(async () => {});

    // 저장을 시작한다 — PATCH 가 대기 중이다.
    await click(mounted.container, "Save", true);
    const patch = io.calls.find(io.isPatch)!;
    await act(async () => {});
    // 복원 버튼이 막혀 있다 — 강제 클릭도 POST 를 보내지 않는다.
    const restoreButton = buttonByLabel(mounted.container, "리비전 1 복원", true);
    expect(restoreButton.disabled).toBe(true);
    await forceClick(restoreButton);
    expect(io.restorePosts()).toHaveLength(0);

    // 저장이 끝나면(패치+갱신 완료) 복원을 다시 시작할 수 있다 — 저장 후 목록 재로드를 끝낸다.
    await resolveCall(patch, { id: "wf-1", name: "이전 이름", status: "active" });
    await act(async () => {});
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow()]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");
    await resolveCall(io.listGets()[io.listGets().length - 1]!, TABLE_REVISIONS);
    await act(async () => {});
    await click(mounted.container, "리비전 1 복원", true);
    expect(mounted.container.querySelector('[role="dialog"]')).toBeTruthy();
    await mounted.unmount();
  });

  it("while a restore runs no second restore can start and only one POST is sent", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    await startTableRestore(io, mounted);
    expect(io.restorePosts()).toHaveLength(1);
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("복원하는 중입니다");
    expect(dialog.querySelectorAll("button")).toHaveLength(0);
    // 뒤의 컨트롤을 누르는 행위는 오버레이에 착지한다 — 진행 중에는 아무 것도 하지 않는다.
    dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(mounted.container.querySelector('[role="dialog"]')).toBe(dialog);
    // 행 복원 버튼도 막혀 있다 — 강제 클릭도 두 번째 대화상자를 열지 않는다.
    const restoreButton = buttonByLabel(mounted.container, "리비전 1 복원", true);
    expect(restoreButton.disabled).toBe(true);
    await forceClick(restoreButton);
    expect(mounted.container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(io.restorePosts()).toHaveLength(1);

    // POST 성공 + 갱신 성공 — 하나의 POST 로 끝나고 잠긴 채 남지 않는다.
    await resolveCall(io.restorePosts()[0]!, { id: "wf-1", name: "복원된 이름", status: "active" });
    await act(async () => {});
    await act(async () => { harness.strictCalls[0]!.resolve([restoredRow()]); });
    await act(async () => {});
    expect(io.restorePosts()).toHaveLength(1);
    expect(editorNameValue(mounted.container)).toBe("복원된 이름");
    expect(saveButton(mounted.container).disabled).toBe(false);
    await mounted.unmount();
  });

  it("a pointer press behind the confirm dialog cancels it and never reaches the control behind it", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await click(mounted.container, "펼치기");
    await resolveCall(io.listGets()[0]!, TABLE_REVISIONS);
    await act(async () => {});
    await click(mounted.container, "리비전 1 복원", true);
    // 확인 상태에서 뒤의 컨트롤(예: 레일의 다른 워크플로)을 누르면 오버레이에 착지해
    // 대화상자가 취소된다 — 뒤 컨트롤은 그 클릭을 받지 않는다.
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await act(async () => {});
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    expect(io.restorePosts()).toHaveLength(0);
    await mounted.unmount();
  });

  it("two restores of different workflows each complete; no workflow stays locked afterwards", async () => {
    const io = stubFetch();
    const harness = createTableHarness([
      workflowRow(),
      workflowRow({ id: "wf-2", name: "다른 워크플로", updatedAt: "2026-01-01T00:00:00.000Z" }),
    ]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    // wf-1 복원 — 끝까지 완료한다(대화상자가 닫히고 초안이 채워진다).
    await driveTableRestore(io, mounted);
    await act(async () => { harness.strictCalls[0]!.resolve([restoredRow(), workflowRow({ id: "wf-2", name: "다른 워크플로", updatedAt: "2026-01-01T00:00:00.000Z" })]); });
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("복원된 이름");
    expect(saveButton(mounted.container).disabled).toBe(false);
    await resolveCall(io.listGets()[1]!, TABLE_REVISIONS);
    await act(async () => {});

    // wf-2 로 갈아탄다(첫 복원의 대화상자가 닫혔으므로 가능하다) — 그리고 wf-2 도 복원해 완료한다.
    await click(mounted.container, "Expand sidebar");
    await click(mounted.container, "다른 워크플로");
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("다른 워크플로");
    await startTableRestore(io, mounted);
    expect(io.restorePosts()).toHaveLength(2);
    await resolveCall(io.restorePosts()[1]!, { id: "wf-2", name: "wf-2 복원됨", status: "active" });
    await act(async () => {});
    await act(async () => { harness.strictCalls[1]!.resolve([restoredRow(), workflowRow({ id: "wf-2", name: "wf-2 복원됨", updatedAt: "2026-01-06T00:00:00.000Z" })]); });
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("wf-2 복원됨");
    expect(saveButton(mounted.container).disabled).toBe(false);

    // wf-1 로 돌아온다 — 잠긴 워크플로 없이 초안이 채워져 있다.
    await click(mounted.container, "복원된 이름");
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("복원된 이름");
    expect(saveButton(mounted.container).disabled).toBe(false);
    await mounted.unmount();
  });

  it("a company change unmounts the table: the late POST answer starts no refresh and the new company shows nothing", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    await startTableRestore(io, mounted);
    const strictCallsBefore = harness.strictCalls.length;
    // 회사 전환 — 표는 회사별 key 로 새로 마운트된다. 옛 표의 동작은 죽는다.
    await mounted.rerender(<harness.Harness companyId="company-2" />);
    await act(async () => {});
    expect(saveButton(mounted.container).disabled).toBe(false);

    // 옛 회사의 늦은 POST 답 — 갱신을 시작하지도 않고 안내도 남지 않는다.
    await resolveCall(io.restorePosts()[0]!, { id: "wf-1", name: "복원된 이름", status: "active" });
    await act(async () => {});
    expect(harness.strictCalls.length).toBe(strictCallsBefore);
    expect(mounted.text()).not.toContain("복원되었습니다");
    expect(mounted.text()).not.toContain("복원이 완료되어");

    // A→B→A 왕복 — 옛 동작은 여전히 아무 일도 하지 않는다.
    await mounted.rerender(<harness.Harness />);
    await act(async () => {});
    expect(harness.strictCalls.length).toBe(strictCallsBefore);
    expect(mounted.text()).not.toContain("복원되었습니다");
    await mounted.unmount();
  });
});

describe("DefinitionsTable — leaving the page during each dialog state (R2)", () => {
  it.each(["confirm", "working", "refused", "refresh-failed"] as const)(
    "leaving the page during the $state state leaves no unhandled rejection",
    async (state) => {
      const io = stubFetch();
      const harness = createTableHarness([workflowRow()]);
      const mounted = await mountTree(<harness.Harness />);
      await act(async () => {});
      await click(mounted.container, "펼치기");
      await resolveCall(io.listGets()[0]!, TABLE_REVISIONS);
      await act(async () => {});
      await click(mounted.container, "리비전 1 복원", true);
      if (state === "confirm") {
        // 확인 상태에서 페이지를 떠난다.
        await mounted.unmount();
        return;
      }
      await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
      if (state === "refused") {
        await resolveCall(io.restorePosts()[0]!, { error: "workflow_definition_restore_target_not_found", details: { code: "workflow_definition_restore_target_not_found" } }, 404);
      } else if (state === "refresh-failed") {
        await resolveCall(io.restorePosts()[0]!, { id: "wf-1", name: "복원된 이름", status: "active" });
        await act(async () => { harness.strictCalls[0]!.reject(new Error("down")); });
      }
      await act(async () => {});
      await mounted.unmount();
      // 페이지를 떠난 뒤 도착하는 늦은 POST 답 — 미처리 거절도 상태 변화도 없다(afterEach 가 확인한다).
      if (state === "working") {
        await resolveCall(io.restorePosts()[0]!, { id: "wf-1", name: "복원된 이름", status: "active" });
      }
      await act(async () => {});
    },
  );
});
