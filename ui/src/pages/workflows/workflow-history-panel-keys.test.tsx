// ui/src/pages/workflows/workflow-history-panel-keys.test.tsx
//
// [S7-1 추가 재작업] 이력 복원 확인 대화상자 "안"에서 누른 키가 뒤의 전역 리스너로 새어 들어가
//   뒤가 반응하는 결함(fk_178ba28ef8ba-verdict-r3-rework.json, P1)의 검증. 실제
//   useGraphEditorShortcuts 훅(창 버블 keydown — Delete 로 그래프 단계 삭제)과 CommandPalette
//   와 같은 형태의 문서 버블 리스너(k+meta/ctrl → 열림)를 마운트하고, 대화상자의 초점된 요소에서
//   Delete·Backspace·f·1·c·g·e·Cmd+K·Ctrl+K 를 눌러 아무 일도 일어나지 않고 아무 것도 열리지
//   않음을 확인한다. 확인 대기·진행 중·갱신 실패 상태를 모두 다룬다. 대화상자가 닫히면 같은 키가
//   다시 동작한다. "Restore archived workflow" 대화상자의 같은 검증은
//   workflow-restore-dialog.test.tsx 에 있다. workflow-history-panel.test.tsx 가 986줄이라
//   (1000줄 한도, 저장소 규칙 8) 같은 주제의 초점화된 검증을 이 파일로 나눴다.

// @vitest-environment jsdom

import { act, type ContextType, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CompanyContext } from "../../context/CompanyContext.js";
import { useGraphEditorShortcuts } from "./graph-editor/useGraphEditorShortcuts.js";
import { WorkflowHistoryPanel, type WorkflowHistoryRestoreOutcome } from "./workflow-history-panel.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
  const listGets = () => calls.filter(isListGet);
  return { calls, isListGet, listGets };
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
  await act(async () => { root.render(node); });
  return {
    container,
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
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

function pressKeyOn(target: Node, key: string, init: { metaKey?: boolean; ctrlKey?: boolean } = {}): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
}

const REVISIONS = [
  { id: "rev-3", number: 3, source: "update", restoredFromRevisionId: null, changedKeys: ["name"], actorAgentId: "agent-1", actorUserId: null, createdAt: "2026-01-03T00:00:00.000Z" },
  { id: "rev-2", number: 2, source: "restore", restoredFromRevisionId: "rev-1", changedKeys: [], actorAgentId: null, actorUserId: "user-1", createdAt: "2026-01-02T00:00:00.000Z" },
  { id: "rev-1", number: 1, source: "create", restoredFromRevisionId: null, changedKeys: null, actorAgentId: null, actorUserId: null, createdAt: "2026-01-01T00:00:00.000Z" },
];

/** [추가 재작업] 그래프 편집기의 실제 단축키 훅을 마운트하는 탐침 — 창 버블 keydown 을
 *   useGraphEditorShortcuts 와 똑같이 수신한다(Delete·Backspace·f·1·c·g·e 행동). */
type GraphShortcutActions = {
  onDeleteSelected: () => void;
  onCancelPendingConnection: () => void;
  onFitCanvas: () => void;
  onResetZoom: () => void;
  onCenterSelected: () => void;
  onToggleGridSnap: () => void;
  onToggleEdgeRouteStyle: () => void;
};

function graphShortcutActions(): GraphShortcutActions {
  return {
    onDeleteSelected: vi.fn(),
    onCancelPendingConnection: vi.fn(),
    onFitCanvas: vi.fn(),
    onResetZoom: vi.fn(),
    onCenterSelected: vi.fn(),
    onToggleGridSnap: vi.fn(),
    onToggleEdgeRouteStyle: vi.fn(),
  };
}

function GraphEditorShortcutsProbe({ actions }: { actions: GraphShortcutActions }): null {
  useGraphEditorShortcuts({ enabled: true, detailsOpen: false, pendingConnection: null, ...actions });
  return null;
}

/** [추가 재작업] CommandPalette.tsx(66-79) 의 리스너와 같은 형태 — 실제 컴포넌트는 라우터·쿼리·
 *   컨텍스트 없이는 마운트할 수 없어, 계획이 허용한 "문서 버블의 같은 리스너 형태"를 쓴다:
 *   k+meta/ctrl → preventDefault + 토글(열림). */
function attachCommandPaletteFormListener(): { toggles: () => number; dispose: () => void } {
  let open = false;
  let opened = 0;
  const handleKeyDown = (e: KeyboardEvent): void => {
    if (e.key.toLowerCase() !== "k" || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    open = !open;
    if (open) opened += 1;
  };
  document.addEventListener("keydown", handleKeyDown);
  return { toggles: () => opened, dispose: () => document.removeEventListener("keydown", handleKeyDown) };
}

function expectNoGlobalReaction(actions: GraphShortcutActions, palette: { toggles: () => number }): void {
  expect(actions.onDeleteSelected).not.toHaveBeenCalled();
  expect(actions.onCancelPendingConnection).not.toHaveBeenCalled();
  expect(actions.onFitCanvas).not.toHaveBeenCalled();
  expect(actions.onResetZoom).not.toHaveBeenCalled();
  expect(actions.onCenterSelected).not.toHaveBeenCalled();
  expect(actions.onToggleGridSnap).not.toHaveBeenCalled();
  expect(actions.onToggleEdgeRouteStyle).not.toHaveBeenCalled();
  expect(palette.toggles()).toBe(0);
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

describe("WorkflowHistoryPanel — keys pressed inside the restore dialog end at the dialog (extra rework)", () => {
  const INSIDE_KEYS = ["Delete", "Backspace", "f", "1", "c", "g", "e"] as const;

  it.each(["confirm", "working", "refresh-failed"] as const)(
    "keys on the focused element inside the dialog change nothing and open nothing in the $state state",
    async (state) => {
      const io = stubFetch();
      const actions = graphShortcutActions();
      const palette = attachCommandPaletteFormListener();
      let settleRun: ((outcome: WorkflowHistoryRestoreOutcome) => void) | null = null;
      const onRestoreRun = vi.fn(() => new Promise<WorkflowHistoryRestoreOutcome>((resolve) => { settleRun = resolve; }));
      const mounted = await mountTree(
        <CompanyContext.Provider value={companyValue(true)}>
          <GraphEditorShortcutsProbe actions={actions} />
          <WorkflowHistoryPanel workflowId="wf-1" onRestoreRun={onRestoreRun} />
        </CompanyContext.Provider>,
      );
      try {
        await click(mounted.container, "펼치기");
        await resolveCall(io.listGets()[0]!, REVISIONS);
        await act(async () => {});
        await click(mounted.container, "리비전 1 복원", true);
        if (state !== "confirm") {
          await click(mounted.container.querySelector('[role="dialog"]') as HTMLElement, "복원", true);
          if (state === "refresh-failed") {
            await act(async () => {
              settleRun?.({
                kind: "refresh-failed",
                message: "down",
                restored: { workflowId: "wf-1", name: "복원된 이름", status: "active" },
              });
            });
          }
        }
        const dialogEl = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
        if (state === "working") expect(dialogEl.textContent).toContain("복원하는 중입니다");
        if (state === "refresh-failed") expect(dialogEl.textContent).toContain("복원은 성공했습니다");
        // 초점은 대화상자 안에 있다. 확인 상태는 초점 가능 요소(취소 버튼)로 옮겨 누르고,
        // 진행 상태(버튼 없음)와 초기 초점은 프레임 자체에서 누른다.
        const targets: Node[] = [dialogEl];
        const firstButton = dialogEl.querySelector("button");
        if (firstButton) {
          firstButton.focus();
          expect(document.activeElement).toBe(firstButton);
          targets.push(firstButton);
        }
        for (const target of targets) {
          for (const key of INSIDE_KEYS) pressKeyOn(target, key);
          pressKeyOn(target, "k", { metaKey: true });
          pressKeyOn(target, "k", { ctrlKey: true });
        }
        expectNoGlobalReaction(actions, palette);
      } finally {
        palette.dispose();
        await act(async () => { settleRun?.({ kind: "abandoned" }); });
        await mounted.unmount();
      }
    },
  );

  it("after the dialog closes the same keys work again", async () => {
    const io = stubFetch();
    const actions = graphShortcutActions();
    const palette = attachCommandPaletteFormListener();
    const onRestoreRun = vi.fn();
    const mounted = await mountTree(
      <CompanyContext.Provider value={companyValue(true)}>
        <GraphEditorShortcutsProbe actions={actions} />
        <WorkflowHistoryPanel workflowId="wf-1" onRestoreRun={onRestoreRun} />
      </CompanyContext.Provider>,
    );
    try {
      await click(mounted.container, "펼치기");
      await resolveCall(io.listGets()[0]!, REVISIONS);
      await act(async () => {});
      await click(mounted.container, "리비전 1 복원", true);
      const dialogEl = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
      const cancel = buttonByLabel(dialogEl, "취소", true);
      cancel.focus();
      pressKeyOn(cancel, "Delete");
      pressKeyOn(cancel, "k", { metaKey: true });
      expectNoGlobalReaction(actions, palette); // 열려 있는 동안은 막힌다.

      await click(dialogEl, "취소", true); // 요청 없이 취소 — 대화상자가 닫힌다.
      expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
      const behind = document.createElement("button");
      behind.textContent = "뒤의 단추";
      document.body.appendChild(behind);
      behind.focus();
      pressKeyOn(behind, "Delete");
      pressKeyOn(behind, "f");
      expect(actions.onDeleteSelected).toHaveBeenCalledTimes(1);
      expect(actions.onFitCanvas).toHaveBeenCalledTimes(1);
      pressKeyOn(behind, "k", { metaKey: true });
      expect(palette.toggles()).toBe(1);
      behind.remove();
    } finally {
      palette.dispose();
      await mounted.unmount();
    }
  });
});
