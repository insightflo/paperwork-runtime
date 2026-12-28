// ui/src/pages/workflows/workflow-save-base-editor.test.tsx
//
// [S7-1b stage C] 편집기 저장 기반(기대 리비전) 계약(계획 7–11번, 승인 항목 C1·C2 의 UI 면).
//   (1) 초안(workflow-definition-edit-draft)은 채워진 행의 latestRevisionId 를 기억한다 —
//       string·null·undefined(필드 없는 마운트) 세 값이 구분된다(7·11번).
//   (2) 저장은 초안이 기억한 id 를 expectedLatestRevisionId 로 실어 보내고(7번), 성공 답의
//       latestRevisionId 로 곧바로 갱신한다(8번) — 갱신으로 불러온 행에서 취하지 않는다.
//       같은 탭에서 두 번 저장이 된다(C1).
//   (3) 서버의 409 details.code "workflow_definition_update_outdated_view" 거부는 문구가 아니라
//       details.code 로만 알아본다: 초안은 그대로 살아 있고(두 번째 탭의 저장, C1), 안내 문구·
//       "현재 버전 열기" 버튼이 뜬다(10번). 버튼은 확인을 받고 엄격 갱신 답의 행으로 초안을
//       다시 채운다(finishHistoryRestore 와 같은 방식 — 화면의 오래된 행이 아니다).
//   (4) 일시정지·재개는 기대 id 를 보내지 않는다(9번). 편집 중인 행이면 답의
//       previousLatestRevisionId 가 기억한 id 와 같을 때만 초안이 새 상태·새 id 를 받는다 —
//       "편집 → 일시정지 → 저장"은 성공하고 일시정지가 유지되며(C1), 남이 바꾼 뒤의 일시정지는
//       일시정지만 되고 이후 저장은 거부된다(C1).

// @vitest-environment jsdom

import { act, useState, type ContextType, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CompanyContext } from "../../context/CompanyContext.js";
import {
  buildWorkflowDefinitionEditDraft,
  emptyWorkflowDefinitionEditDraft,
} from "./workflow-definition-edit-draft.js";
import { DefinitionsTable } from "./workflow-definitions-table.js";
import type { WorkflowOverviewData } from "./workflow-page-types.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// 표(테이블) 테스트 범위 밖 자식: 마운트 시 fetch 하는 웹훅 패널과 자체 폼 컨트롤을 렌더하는
// 스텝 워크스페이스는 고정한다(workflow-history-panel 테스트와 같은 고정 방식).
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

/** [S7-1b C] 저장·일시정지가 보내는 PATCH 를 붙잡아 두는 fetch 고정 — 답은 테스트가 순서대로 준다. */
function stubFetch() {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn((url: string | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => { calls.push({ url: String(url), init, resolve, reject }); }));
  vi.stubGlobal("fetch", fetchMock);
  const isPatch = (call: FetchCall) => call.init?.method === "PATCH";
  /** PATCH 호출 전체 목록 중 지정한 순서(0부터)의 것 — 테스트는 항상 이 순서대로 응답한다. */
  const patchAt = (which: number): FetchCall => {
    const call = calls.filter(isPatch)[which];
    if (!call) throw new Error(`no PATCH call #${which} (total ${calls.filter(isPatch).length})`);
    return call;
  };
  return { calls, isPatch, patchAt, patchCount: () => calls.filter(isPatch).length };
}

async function respondPatch(io: ReturnType<typeof stubFetch>, which: number, body: unknown, status = 200): Promise<void> {
  await act(async () => { io.patchAt(which).resolve(jsonResponse(body, status)); });
  // fetch → json → 상태 갱신으로 이어지는 마이크로태스크 사슬이 흐르게 한 틱을 둔다.
  await act(async () => {});
}

function patchBody(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init!.body)) as Record<string, unknown>;
}

/** [S7-1b A] 서버가 내는 오래된 뷰 거부 — details.code 로만 판별해야 하는 계약 문구. */
function outdatedViewRefusal(): { body: Record<string, unknown>; status: number } {
  return {
    status: 409,
    body: {
      error: "workflow_definition_update_outdated_view: the expected latest revision is not the current highest one",
      details: { code: "workflow_definition_update_outdated_view" },
    },
  };
}

type WorkflowRow = WorkflowOverviewData["workflows"][number];

function workflowRow(overrides: Record<string, unknown> = {}): WorkflowRow {
  return {
    id: "wf-1", name: "첫 이름", description: "", status: "active", triggerLabels: [], labelIds: [],
    steps: [], legacyMetadata: {}, updatedAt: "2026-01-01T00:00:00.000Z", ...overrides,
  } as unknown as WorkflowRow;
}

/** 저장 성공 답 — 잠긴 트랜잭션 안에서 읽은 개정 id 두 개를 실은 직렬화 정의(stage B). */
function savedDefinitionAnswer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "wf-1", name: "첫 이름", description: "", status: "active", steps: [], legacyMetadata: {},
    latestRevisionId: "rev-2", previousLatestRevisionId: "rev-1", ...overrides,
  };
}

type RefreshCall = { resolve: (rows: WorkflowRow[]) => void; reject: (error: Error) => void };

/**
 * 표를 직접 마운트하는 하네스 — 페이지가 건네는 두 갱신을 흉내낸다: refreshOverview(거절 안 함,
 * 갱신 답은 prop 도 갱신)과 refreshOverviewStrict(불러온 데이터를 돌려주고 실패는 거절).
 * 두 갱신의 답은 모두 테스트가 제어한다(workflow-history-panel 테스트와 같은 방식). 페이지처럼
 * 활성/보관 중 한 목록의 행만 표에 건넨다 — 갱신 답에는 두 목록의 행이 모두 있다.
 */
function createTableHarness(initialWorkflows: WorkflowRow[], shownArchived = false) {
  const refreshCalls: RefreshCall[] = [];
  const strictCalls: RefreshCall[] = [];
  let setWorkflowsExternal: ((rows: WorkflowRow[]) => void) | null = null;
  const refreshOverview = vi.fn(() => new Promise<void>((resolve, reject) => {
    refreshCalls.push({
      resolve: (rows) => { setWorkflowsExternal?.(rows); resolve(); },
      reject,
    });
  }));
  const refreshOverviewStrict = vi.fn((): Promise<WorkflowOverviewData | undefined> =>
    new Promise((resolve, reject) => {
      strictCalls.push({
        resolve: (rows) => { setWorkflowsExternal?.(rows); resolve({ workflows: rows, activeRuns: [], recentRuns: [], projects: [], labels: [] }); },
        reject,
      });
    }));
  function Harness({ companyId = "company-1" }: { companyId?: string } = {}): ReactElement {
    const [workflows, setWorkflows] = useState<WorkflowRow[]>(initialWorkflows);
    setWorkflowsExternal = setWorkflows;
    return (
      <CompanyContext.Provider value={companyValue(companyId)}>
        <DefinitionsTable
          key={companyId}
          workflows={workflows.filter((row) => shownArchived === (row.status === "archived"))}
          companyId={companyId}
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
  return { refreshOverview, refreshCalls, strictCalls, Harness };
}

type PanelCompanyContextValue = NonNullable<ContextType<typeof CompanyContext>>;

function companyValue(companyId: string): PanelCompanyContextValue {
  return { canWrite: true, selectedCompanyId: companyId } as unknown as PanelCompanyContextValue;
}

async function mountTree(node: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    async rerender(next: ReactElement) { await act(async () => { root.render(next); }); },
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

/** 편집기 왼쪽 목록에서 다른 워크플로를 연다 — 이 버튼은 저장·일시정지 답을 기다리는 동안에도 열려 있다. */
async function openRow(root: HTMLElement, rowName: string): Promise<void> {
  if (root.querySelector('button[aria-label="Expand sidebar"]')) await click(root, "Expand sidebar", true);
  const button = [...root.querySelectorAll("button")].find((candidate) =>
    [...candidate.querySelectorAll("strong")].some((node) => node.textContent?.trim() === rowName));
  expect(button, `rail row "${rowName}" not found`).toBeTruthy();
  expect(button!.disabled).toBe(false);
  await act(async () => { button!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

async function save(root: HTMLElement): Promise<void> {
  await click(root, "Save", true);
}

async function pause(root: HTMLElement): Promise<void> {
  await click(root, "Pause", true);
}

function editorNameInput(root: HTMLElement): HTMLInputElement {
  const input = root.querySelector('input[aria-label="Workflow name"]') as HTMLInputElement | null;
  expect(input, "editor name input not found").toBeDefined();
  return input!;
}

function editorNameValue(root: HTMLElement): string {
  return editorNameInput(root).value;
}

async function setEditorName(root: HTMLElement, value: string): Promise<void> {
  const input = editorNameInput(root);
  // React 의 값 추적기를 우회하는 네이티브 setter — 추적기를 거치면 input 이벤트가 “값 변화 없음”으로 간주돼 onChange 가 일어나지 않는다.
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function editorStatusValue(root: HTMLElement): string {
  const select = root.querySelector('select[aria-label="Status"]') as HTMLSelectElement | null;
  expect(select, "editor status select not found").toBeDefined();
  return select!.value;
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

describe("workflow definition edit draft — save base revision id (points 7, 11)", () => {
  it("remembers the row's latestRevisionId: a string, null for a definition without revisions, and undefined for mounts without the field", () => {
    expect(buildWorkflowDefinitionEditDraft(workflowRow({ latestRevisionId: "rev-1" })).saveBaseRevisionId).toBe("rev-1");
    expect(buildWorkflowDefinitionEditDraft(workflowRow({ latestRevisionId: null })).saveBaseRevisionId).toBe(null);
    expect(buildWorkflowDefinitionEditDraft(workflowRow()).saveBaseRevisionId).toBeUndefined();
    // 숫자 등 다른 값은 알 수 없는 값으로 취급해 필드를 실어 보내지 않는다(undefined).
    expect(buildWorkflowDefinitionEditDraft(workflowRow({ latestRevisionId: 7 })).saveBaseRevisionId).toBeUndefined();
    // 마운트 전 빈 초안도 필드를 실어 보내지 않는다(undefined).
    expect(emptyWorkflowDefinitionEditDraft().saveBaseRevisionId).toBeUndefined();
  });
});

describe("DefinitionsTable — the editor save base (S7-1b stage C)", () => {
  it("C1 — a save sends the remembered id and adopts the answer id at once: saving twice in one tab works, and the id never comes from the refreshed row (points 7, 8)", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow({ latestRevisionId: "rev-1" })]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await setEditorName(mounted.container, "탭 A 편집");

    await save(mounted.container);
    // 저장은 초안이 기억한 id 를 기대 리비전으로 실어 보낸다.
    expect(patchBody(io.patchAt(0))).toMatchObject({ name: "탭 A 편집", expectedLatestRevisionId: "rev-1" });
    await respondPatch(io, 0, savedDefinitionAnswer({ name: "탭 A 편집", latestRevisionId: "rev-2", previousLatestRevisionId: "rev-1" }));
    // 갱신 답의 행이 다른 id 를 실어 와도(그 사이 남의 저장이 끼어든 갱신) 초안의 기대 id 는
    //   PATCH 답에서 온 rev-2 여야 한다 — 갱신된 행에서 취하면 남의 변경을 내 것으로 오인한다.
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow({ name: "탭 A 편집", latestRevisionId: "rev-9" })]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");

    // 같은 탭에서 두 번째 저장 — PATCH 답에서 얻은 rev-2 를 보낸다(rev-9 가 아니다).
    await save(mounted.container);
    expect(patchBody(io.patchAt(1))).toMatchObject({ expectedLatestRevisionId: "rev-2" });
    await respondPatch(io, 1, savedDefinitionAnswer({ name: "탭 A 편집", latestRevisionId: "rev-3", previousLatestRevisionId: "rev-2" }));
    await act(async () => { harness.refreshCalls[1]!.resolve([workflowRow({ name: "탭 A 편집", latestRevisionId: "rev-3" })]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");
    await mounted.unmount();
  });

  it("C1 — a second tab's save on the same base is refused by details.code: the draft stays complete, no refresh runs, and the refusal notice with the open-current-version button appears (point 10)", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow({ latestRevisionId: "rev-1" })]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await setEditorName(mounted.container, "탭 B 편집");

    await save(mounted.container);
    expect(patchBody(io.patchAt(0))).toMatchObject({ expectedLatestRevisionId: "rev-1" });
    const refusal = outdatedViewRefusal();
    await respondPatch(io, 0, refusal.body, refusal.status);

    // 초안은 그대로 살아 있다(두 번째 탭의 편집 내용이 보존된다) — 아무 것도 저장되지 않았다.
    expect(editorNameValue(mounted.container)).toBe("탭 B 편집");
    expect(mounted.text()).not.toContain("저장되었습니다.");
    expect(mounted.text()).not.toContain("수정 실패");
    // 거부는 갱신 없이 끝난다 — 서버가 아무 것도 쓰지 않았으므로 화면을 다시 읽을 이유도 없다.
    expect(harness.refreshOverview).not.toHaveBeenCalled();
    // 안내 문구 — 다른 곳(같은 사람의 다른 탭·서버 설정)에서 바뀌었다, 저장되지 않았다, 이력 확인 안내.
    expect(mounted.text()).toContain("그동안 이 워크플로가 다른 곳에서");
    expect(mounted.text()).toContain("저장되지 않았습니다");
    expect(mounted.text()).toContain("이력");
    expect(buttonByLabel(mounted.container, "현재 버전 열기", true)).toBeTruthy();

    // 초안의 기대 id 도 그대로다 — 다시 저장해도 여전히 rev-1 을 보낸다(거부는 초안을 바꾸지 않는다).
    await save(mounted.container);
    expect(patchBody(io.patchAt(1))).toMatchObject({ expectedLatestRevisionId: "rev-1" });
    await respondPatch(io, 1, refusal.body, refusal.status);
    expect(editorNameValue(mounted.container)).toBe("탭 B 편집");
    await mounted.unmount();
  });

  it("a 409 whose text mentions the code but whose details.code differs is a generic save failure, not the refusal (recognised by details.code only)", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow({ latestRevisionId: "rev-1" })]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await setEditorName(mounted.container, "탭 B 편집");

    await save(mounted.container);
    // 문구에는 코드가 있지만 details.code 가 다르다 — 문구로 판별하면 안 된다.
    await respondPatch(io, 0, {
      error: "workflow_definition_update_outdated_view: the expected latest revision is not the current highest one",
      details: { code: "something_else" },
    }, 409);

    expect(mounted.text()).toContain("수정 실패");
    expect(mounted.text()).not.toContain("그동안 이 워크플로가 다른 곳에서");
    expect(editorNameValue(mounted.container)).toBe("탭 B 편집");
    await mounted.unmount();
  });

  it("point 10 — the open-current-version button asks first, and fills the draft from the row of the strict refresh answer, never from the row on screen", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow({ latestRevisionId: "rev-1", name: "옛 이름" })]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await setEditorName(mounted.container, "탭 B 편집");

    await save(mounted.container);
    const refusal = outdatedViewRefusal();
    await respondPatch(io, 0, refusal.body, refusal.status);

    // 확인을 거절하면 아무 일도 일어나지 않는다 — 엄격 갱신도, 초안 교체도 없다.
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click(mounted.container, "현재 버전 열기", true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.strictCalls).toHaveLength(0);
    expect(editorNameValue(mounted.container)).toBe("탭 B 편집");
    expect(mounted.text()).toContain("그동안 이 워크플로가 다른 곳에서");

    // 확인하면 엄격 갱신을 기다린다 — 그 답이 오기 전까지 초안은 그대로다.
    confirm.mockReturnValue(true);
    await click(mounted.container, "현재 버전 열기", true);
    expect(harness.strictCalls).toHaveLength(1);
    expect(editorNameValue(mounted.container)).toBe("탭 B 편집");
    // 갱신 답의 행(현재 버전, 새 개정 id)으로 초안을 채운다 — 화면의 오래된 행("옛 이름")이 아니다.
    await act(async () => { harness.strictCalls[0]!.resolve([workflowRow({ name: "현재 버전 이름", latestRevisionId: "rev-9" })]); });
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("현재 버전 이름");
    expect(mounted.text()).not.toContain("그동안 이 워크플로가 다른 곳에서");

    // 다시 채워진 초안은 답의 행에서 온 id 로 저장한다 — 이제 저장이 된다.
    await save(mounted.container);
    expect(patchBody(io.patchAt(1))).toMatchObject({ name: "현재 버전 이름", expectedLatestRevisionId: "rev-9" });
    await respondPatch(io, 1, savedDefinitionAnswer({ name: "현재 버전 이름", latestRevisionId: "rev-10", previousLatestRevisionId: "rev-9" }));
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow({ name: "현재 버전 이름", latestRevisionId: "rev-10" })]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");
    await mounted.unmount();
  });

  it("C1 — edit, pause the same workflow, save: the pause sends no expected id, the draft takes the new status and id, and the save works and stays paused (point 9)", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow({ latestRevisionId: "rev-1", status: "active" })]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await setEditorName(mounted.container, "일시정지 후 저장");
    expect(editorStatusValue(mounted.container)).toBe("active");

    await pause(mounted.container);
    // 일시정지는 결코 거부돼서는 안 된다 — 기대 id 를 실어 보내지 않는다.
    expect("expectedLatestRevisionId" in patchBody(io.patchAt(0))).toBe(false);
    expect(patchBody(io.patchAt(0))).toEqual({ status: "paused" });
    await respondPatch(io, 0, savedDefinitionAnswer({ status: "paused", latestRevisionId: "rev-2", previousLatestRevisionId: "rev-1" }));
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow({ latestRevisionId: "rev-2", status: "paused", name: "일시정지 후 저장" })]); });
    await act(async () => {});

    // 초안은 새 상태와 새 id 를 받았다 — 저장 패치의 status 가 paused 이므로 일시정지가 유지된다.
    expect(editorStatusValue(mounted.container)).toBe("paused");
    await save(mounted.container);
    expect(patchBody(io.patchAt(1))).toMatchObject({ status: "paused", expectedLatestRevisionId: "rev-2" });
    await respondPatch(io, 1, savedDefinitionAnswer({ status: "paused", latestRevisionId: "rev-3", previousLatestRevisionId: "rev-2" }));
    await act(async () => { harness.refreshCalls[1]!.resolve([workflowRow({ latestRevisionId: "rev-3", status: "paused", name: "일시정지 후 저장" })]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");
    await mounted.unmount();
  });

  it("C1 — pause after someone else's change: the pause itself works and sends no id, the draft stays as it was, and the later save is refused", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow({ latestRevisionId: "rev-1", status: "active" })]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await setEditorName(mounted.container, "탭 B 편집");
    expect(editorStatusValue(mounted.container)).toBe("active");

    await pause(mounted.container);
    expect("expectedLatestRevisionId" in patchBody(io.patchAt(0))).toBe(false);
    // 남이 이미 rev-2 로 바꿨다 — 일시정지는 그 위에서 일어나고 성공한다.
    await respondPatch(io, 0, savedDefinitionAnswer({ status: "paused", latestRevisionId: "rev-3", previousLatestRevisionId: "rev-2" }));
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow({ latestRevisionId: "rev-3", status: "paused", name: "탭 B 편집" })]); });
    await act(async () => {});

    // 일시정지 자체는 성공했다(오류 안내 없음), 그러나 초안은 예전 상태 그대로다.
    expect(mounted.text()).not.toContain("status 변경 실패");
    expect(editorStatusValue(mounted.container)).toBe("active");

    // 이후 저장은 여전히 rev-1 을 기대하므로 거부된다 — 조용한 덮어쓰기가 아니다.
    await save(mounted.container);
    expect(patchBody(io.patchAt(1))).toMatchObject({ expectedLatestRevisionId: "rev-1" });
    const refusal = outdatedViewRefusal();
    await respondPatch(io, 1, refusal.body, refusal.status);
    expect(mounted.text()).toContain("그동안 이 워크플로가 다른 곳에서");
    expect(editorNameValue(mounted.container)).toBe("탭 B 편집");
    await mounted.unmount();
  });

  // [S7-1b] 답을 기다리는 동안 편집기가 다른 초안으로 넘어갈 수 있다(행 클릭은 막히지 않는다).
  //   늦은 답은 그 답을 보낸 초안에만 적용된다.
  it("a late save answer never reaches a draft opened in the meantime: A -> B -> A keeps the base of the reopened row", async () => {
    const io = stubFetch();
    const harness = createTableHarness([
      workflowRow({ latestRevisionId: "rev-1" }),
      workflowRow({ id: "wf-2", name: "둘째", latestRevisionId: "b-1" }),
    ]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await setEditorName(mounted.container, "저장한 이름");
    await save(mounted.container);
    await openRow(mounted.container, "둘째");
    expect(editorNameValue(mounted.container)).toBe("둘째");
    await openRow(mounted.container, "첫 이름");
    expect(editorNameValue(mounted.container)).toBe("첫 이름");
    await respondPatch(io, 0, savedDefinitionAnswer({ name: "저장한 이름" }));
    await act(async () => { harness.refreshCalls[0]!.resolve([
      workflowRow({ name: "저장한 이름", latestRevisionId: "rev-2" }),
      workflowRow({ id: "wf-2", name: "둘째", latestRevisionId: "b-1" }),
    ]); });
    await act(async () => {});
    // 다시 연 초안은 저장 전의 옛 내용이다 — 새 id 를 붙이면 방금 저장한 이름을 조용히 되돌린다.
    await save(mounted.container);
    expect(patchBody(io.patchAt(1))).toMatchObject({ name: "첫 이름", expectedLatestRevisionId: "rev-1" });
    await mounted.unmount();
  });

  it("a late refusal or pause answer of A leaves the open draft of B alone, and the refusal of A is still told by name", async () => {
    const io = stubFetch();
    const rows = [
      workflowRow({ latestRevisionId: null }),
      workflowRow({ id: "wf-2", name: "둘째", latestRevisionId: null }),
    ];
    const harness = createTableHarness(rows);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await pause(mounted.container);
    await openRow(mounted.container, "둘째");
    await respondPatch(io, 0, savedDefinitionAnswer({ status: "paused", latestRevisionId: "rev-1", previousLatestRevisionId: null }));
    await act(async () => { harness.refreshCalls[0]!.resolve(rows); });
    await act(async () => {});
    expect(editorStatusValue(mounted.container)).toBe("active");

    await openRow(mounted.container, "첫 이름");
    await save(mounted.container);
    await openRow(mounted.container, "둘째");
    const refusal = outdatedViewRefusal();
    await respondPatch(io, 1, refusal.body, refusal.status);
    expect(mounted.text()).toContain("첫 이름: 그동안 이 워크플로가 다른 곳에서");
    expect(mounted.text()).not.toContain("현재 버전 열기");
    await save(mounted.container);
    expect(patchBody(io.patchAt(2))).toMatchObject({ name: "둘째", status: "active", expectedLatestRevisionId: null });
    await mounted.unmount();
  });

  it("open the present version: a draft opened while the refresh runs is not replaced", async () => {
    const io = stubFetch();
    const rows = [workflowRow({ latestRevisionId: "rev-1" }), workflowRow({ id: "wf-2", name: "둘째", latestRevisionId: "b-1" })];
    const harness = createTableHarness(rows);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await save(mounted.container);
    const refusal = outdatedViewRefusal();
    await respondPatch(io, 0, refusal.body, refusal.status);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(mounted.container, "현재 버전 열기", true);
    await openRow(mounted.container, "둘째");
    await setEditorName(mounted.container, "둘째 편집 중");
    await act(async () => { harness.strictCalls[0]!.resolve(rows); });
    await act(async () => {});
    expect(editorNameValue(mounted.container)).toBe("둘째 편집 중");
    await mounted.unmount();
  });

  it.each([
    { title: "archived elsewhere", shownArchived: false, gone: "archived", other: true },
    { title: "archived elsewhere, the list is empty then", shownArchived: false, gone: "archived", other: false },
    { title: "taken out of the archive elsewhere", shownArchived: true, gone: "active", other: true },
    { title: "deleted elsewhere", shownArchived: false, gone: null, other: true },
  ])("open the present version, but it left the shown list ($title): no other list's row is opened and the person is told", async ({ shownArchived, gone, other }) => {
    const io = stubFetch();
    const shown = shownArchived ? "archived" : "active";
    const second = workflowRow({ id: "wf-2", name: "둘째", status: shown, latestRevisionId: "b-1" });
    const others = other ? [second] : [];
    const harness = createTableHarness([workflowRow({ status: shown, latestRevisionId: "rev-1" }), ...others], shownArchived);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await setEditorName(mounted.container, "내 편집");
    await save(mounted.container);
    const refusal = outdatedViewRefusal();
    await respondPatch(io, 0, refusal.body, refusal.status);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(mounted.container, "현재 버전 열기", true);
    const now = gone ? [workflowRow({ name: "현재 이름", status: gone, latestRevisionId: "rev-9" })] : [];
    await act(async () => { harness.strictCalls[0]!.resolve([...now, ...others]); });
    await act(async () => {});
    expect(mounted.text()).toContain('"첫 이름" 워크플로가 이 목록에 더 이상 없어 편집기를 닫았습니다');
    // [S7-1c ①] 이 안내는 분류(재사용/수동) 변경 가능성과 확인할 곳(재사용/수동·활성/보관)까지 말한다.
    expect(mounted.text()).toContain("분류(재사용/수동)");
    expect(mounted.text()).toContain("재사용/수동 분류와 활성·보관 목록");
    expect(mounted.text()).not.toContain("현재 버전 열기");
    if (other) expect(editorNameValue(mounted.container)).toBe("둘째");
    await mounted.unmount();
  });

  it("a refused draft whose workflow leaves the list through an ordinary refresh is not closed silently", async () => {
    const io = stubFetch();
    const second = workflowRow({ id: "wf-2", name: "둘째", latestRevisionId: "b-1" });
    const harness = createTableHarness([workflowRow({ latestRevisionId: "rev-1" }), second]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await save(mounted.container);
    const refusal = outdatedViewRefusal();
    await respondPatch(io, 0, refusal.body, refusal.status);
    await pause(mounted.container);
    await respondPatch(io, 1, savedDefinitionAnswer({ status: "archived", latestRevisionId: "rev-9", previousLatestRevisionId: "rev-8" }));
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow({ status: "archived" }), second]); });
    await act(async () => {});
    expect(mounted.text()).toContain('"첫 이름" 워크플로가 이 목록에 더 이상 없어 편집기를 닫았습니다');
    // [S7-1c ①] 같은 안내의 분류·목록 안내 문구도 핀으로 못 박는다.
    expect(mounted.text()).toContain("분류(재사용/수동)");
    expect(mounted.text()).toContain("재사용/수동 분류와 활성·보관 목록");
    await mounted.unmount();
  });

  // [S7-1c ②] 목록이 먼저 비는 순서의 핀 저장 — 저장(PATCH)이 진행 중일 때 페이지 갱신이 빈
  //   목록으로 돌아와 편집기를 닫은 뒤(초안 세대 상승) 늦은 409 거부가 도착해도, 이름을 붙인
  //   거부 안내만 남는다: 초안은 다시 열리지 않고 "현재 버전 열기" 버튼도 뜨지 않는다.
  it("S7-1c ② — an empty list arrives while the save is in flight, then the late 409 refusal is told by name without reopening any draft", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow({ latestRevisionId: "rev-1" })]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});
    await save(mounted.container);

    // 저장이 진행 중인 상태에서 페이지 갱신이 [] 로 돌아온다 — 행이 사라진 효과가 편집기를 닫고
    //   초안 세대를 올린다(자동 열림은 빈 목록에서 일어나지 않는다).
    await act(async () => {
      void harness.refreshOverview();
      harness.refreshCalls[0]!.resolve([]);
    });
    await act(async () => {});

    // 그 뒤에 늦은 409 거부가 도착한다 — 닫힌 초안의 거부이므로 이름을 붙여 알리기만 한다.
    const refusal = outdatedViewRefusal();
    await respondPatch(io, 0, refusal.body, refusal.status);
    expect(mounted.text()).toContain("첫 이름: 그동안 이 워크플로가 다른 곳에서");
    expect(mounted.text()).toContain("재사용/수동 분류와 활성·보관 목록");
    // 초안은 다시 열리지 않고 거부 안내의 버튼도 뜨지 않는다 — 일반 실패·성공 문구도 없다.
    expect(mounted.text()).not.toContain("현재 버전 열기");
    expect(mounted.text()).not.toContain("수정 실패");
    expect(mounted.text()).not.toContain("저장되었습니다.");
    expect(mounted.container.querySelector('input[aria-label="Workflow name"]')).toBeNull();
    expect(harness.strictCalls).toHaveLength(0);
    await mounted.unmount();
  });

  it("point 11 — a row without latestRevisionId sends no field on every save, and a null id is sent as null (a definition without revisions)", async () => {
    const io = stubFetch();
    const harness = createTableHarness([workflowRow()]);
    const mounted = await mountTree(<harness.Harness />);
    await act(async () => {});

    await save(mounted.container);
    expect("expectedLatestRevisionId" in patchBody(io.patchAt(0))).toBe(false);
    await respondPatch(io, 0, { id: "wf-1", name: "첫 이름", status: "active" });
    await act(async () => { harness.refreshCalls[0]!.resolve([workflowRow()]); });
    await act(async () => {});
    expect(mounted.text()).toContain("저장되었습니다.");
    // 답에 id 를 실어 오지 않으면 초안도 id 를 모른다(undefined) — 두 번째 저장도 필드를 실지 않는다.
    await save(mounted.container);
    expect("expectedLatestRevisionId" in patchBody(io.patchAt(1))).toBe(false);
    await respondPatch(io, 1, { id: "wf-1", name: "첫 이름", status: "active" });
    await act(async () => { harness.refreshCalls[1]!.resolve([workflowRow()]); });
    await act(async () => {});
    await mounted.unmount();

    // 리비전 없는 정의의 행은 null 을 담고 저장은 null 을 보낸다(서버 A2: null 은 통과한다).
    const nullIo = stubFetch();
    const nullHarness = createTableHarness([workflowRow({ latestRevisionId: null })]);
    const nullMounted = await mountTree(<nullHarness.Harness />);
    await act(async () => {});
    await save(nullMounted.container);
    expect(patchBody(nullIo.patchAt(0))).toMatchObject({ expectedLatestRevisionId: null });
    await respondPatch(nullIo, 0, savedDefinitionAnswer({ latestRevisionId: null, previousLatestRevisionId: null }));
    await act(async () => { nullHarness.refreshCalls[0]!.resolve([workflowRow({ latestRevisionId: null })]); });
    await act(async () => {});
    expect(nullMounted.text()).toContain("저장되었습니다.");
    await nullMounted.unmount();
  });
});
