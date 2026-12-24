// ui/src/pages/workflows/workflow-restore-dialog.test.tsx
//
// [S7-1 U2] 확인 대화상자 프레임(초점·Escape·오버레이) 계약. workflow-restore-dialog.tsx 에서
//   내보낸 WorkflowConfirmDialogFrame 은 기존 WorkflowRestoreDialog 가 쓰던 초점 trap·문서
//   Escape·오버레이 클릭 취소·초점 복원·본문 스크롤 잠금을 그대로 제공하며, 이력 복원 확인
//   대화상자(U3)도 같은 프레임을 쓴다(그 동작을 두 번 쓰지 않는다). ui/dialog.tsx 기본 요소는
//   쓰지 않는다(애니메이션·토큰 밖 색).

// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { WorkflowConfirmDialogFrame, WorkflowRestoreDialog } from "./workflow-restore-dialog.js";
import { useGraphEditorShortcuts } from "./graph-editor/useGraphEditorShortcuts.js";
import type { WorkflowSummary } from "./workflow-page-types.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const unhandled: unknown[] = [];
const rejectionListener = (reason: unknown) => { unhandled.push(reason); };
beforeAll(() => { process.on("unhandledRejection", rejectionListener); });
afterAll(() => { process.off("unhandledRejection", rejectionListener); });
afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  expect(unhandled, "rejections must be handled").toEqual([]);
  unhandled.length = 0;
});

async function mount(node: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const trigger = document.createElement("button");
  trigger.textContent = "opener";
  document.body.appendChild(trigger);
  trigger.focus();
  const root: Root = createRoot(container);
  let rendered = true;
  await act(async () => { root.render(node); });
  return {
    container,
    trigger,
    async rerender(next: React.ReactElement) { await act(async () => { root.render(next); }); },
    async unmount() {
      if (!rendered) return;
      rendered = false;
      await act(async () => { root.unmount(); });
      // 컨테이너만 제거한다 — 트리거는 초점 복원 단언이 끝날 때까지 문서에 남아야 한다.
      container.remove();
    },
  };
}

function pressKey(target: Node, key: string, shiftKey = false): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
}

const dialog = (container: HTMLElement) => {
  const found = container.querySelector('[role="dialog"]');
  expect(found, "role=dialog not found").toBeDefined();
  return found as HTMLElement;
};

/** 수식어까지 담아 누르고 사건을 돌려준다 — 기본 동작 여부(defaultPrevented)를 단언할 때 쓴다. */
function pressKeyOn(
  target: Node,
  key: string,
  init: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean } = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

/** 프레임 뒤에 있는 페이지의 keydown 수신자들 — useGraphEditorShortcuts(창 버블, Delete 로 단계 삭제)와
 *   CommandPalette(문서 버블, Cmd+K 로 열림)와 같은 위치·단계의 리스너를 재현한다. */
function recordBehindKeydown(): { seen: string[]; dispose: () => void } {
  const seen: string[] = [];
  const onWindow = (event: KeyboardEvent) => { seen.push(`window:${event.key}`); };
  const onDocument = (event: KeyboardEvent) => { seen.push(`document:${event.key}`); };
  window.addEventListener("keydown", onWindow);
  document.addEventListener("keydown", onDocument);
  return {
    seen,
    dispose: () => {
      window.removeEventListener("keydown", onWindow);
      document.removeEventListener("keydown", onDocument);
    },
  };
}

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

describe("WorkflowConfirmDialogFrame — focus, Escape and overlay contract", () => {
  it("renders a modal dialog titled by prop and cancels on document Escape", async () => {
    const onCancel = vi.fn();
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="프레임 제목" onCancel={onCancel}>
        <button type="button">확인</button>
      </WorkflowConfirmDialogFrame>,
    );
    const node = dialog(mounted.container);
    expect(node.getAttribute("aria-modal")).toBe("true");
    expect(node.textContent).toContain("프레임 제목");
    // 문서 수준 Escape — 프레임 밖 포커스에서도 닫힌다.
    pressKey(document, "Escape");
    expect(onCancel).toHaveBeenCalledTimes(1);
    await mounted.unmount();
  });

  it("traps Tab focus inside the dialog (shift+Tab from first wraps to last)", async () => {
    const onCancel = vi.fn();
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="프레임 제목" onCancel={onCancel}>
        <button type="button">하나</button>
        <button type="button">둘</button>
      </WorkflowConfirmDialogFrame>,
    );
    const node = dialog(mounted.container);
    expect(document.activeElement).toBe(node);
    pressKey(node, "Tab", true);
    const buttons = [...node.querySelectorAll("button")];
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
    pressKey(node, "Tab");
    expect(document.activeElement).toBe(buttons[0]);
    await mounted.unmount();
  });

  it("cancels on overlay mousedown but not on dialog mousedown", async () => {
    const onCancel = vi.fn();
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="프레임 제목" onCancel={onCancel}>
        <button type="button">확인</button>
      </WorkflowConfirmDialogFrame>,
    );
    const node = dialog(mounted.container);
    node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onCancel).not.toHaveBeenCalled();
    node.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    await mounted.unmount();
  });

  it("restores focus to the opener and unlocks body scroll on unmount", async () => {
    const beforeOverflow = document.body.style.overflow;
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="프레임 제목" onCancel={() => {}}>
        <button type="button">확인</button>
      </WorkflowConfirmDialogFrame>,
    );
    expect(document.body.style.overflow).toBe("hidden");
    await mounted.unmount();
    expect(document.body.style.overflow).toBe(beforeOverflow);
    expect(document.activeElement).toBe(mounted.trigger);
  });

  it("dialog-level Escape also cancels without bubbling twice", async () => {
    const onCancel = vi.fn();
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="프레임 제목" onCancel={onCancel}>
        <button type="button">확인</button>
      </WorkflowConfirmDialogFrame>,
    );
    const node = dialog(mounted.container);
    pressKey(node, "Escape");
    expect(onCancel).toHaveBeenCalledTimes(1);
    await mounted.unmount();
  });
});

describe("WorkflowConfirmDialogFrame — blocks the page behind it (R2 A2)", () => {
  it("stops a keydown that starts behind the dialog before React, document and window handlers see it", async () => {
    const io = recordBehindKeydown();
    const behind = vi.fn();
    const mounted = await mount(
      <div>
        <button type="button" onKeyDown={behind}>뒤의 단추</button>
        <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
          <button type="button">확인</button>
        </WorkflowConfirmDialogFrame>
      </div>,
    );
    const behindButton = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "뒤의 단추")!;
    try {
      // 그래프 편집기의 Delete 단축키와 같은 사건(뒤의 요소에서 시작)과 커맨드 팔레트의
      // Cmd+K 와 같은 사건(문서에서 시작) — 어느 쪽도 뒤의 수신자에 도달하지 않는다.
      pressKey(behindButton, "Delete");
      pressKey(document, "k");
      expect(behind).not.toHaveBeenCalled();
      expect(io.seen).toEqual([]);
    } finally {
      io.dispose();
      await mounted.unmount();
    }
  });

  it("keys that start inside the dialog work inside it and end at the dialog (typing, Enter)", async () => {
    const io = recordBehindKeydown();
    const onTyping = vi.fn();
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
        <input aria-label="메모" onKeyDown={onTyping} />
        <button type="button">확인</button>
      </WorkflowConfirmDialogFrame>,
    );
    try {
      pressKey(mounted.container.querySelector("input")!, "a");
      expect(onTyping).toHaveBeenCalledTimes(1); // 안의 입력은 계속 동작한다.
      const confirm = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "확인")!;
      const enter = pressKeyOn(confirm, "Enter");
      expect(enter.defaultPrevented).toBe(false); // 기본 동작(버튼 누름)도 막지 않는다.
      expect(io.seen).toEqual([]); // 문서·창의 전역 리스너에는 도달하지 않는다 — 프레임에서 끝난다.
    } finally {
      io.dispose();
      await mounted.unmount();
    }
  });

  it("Tab pressed while focus is outside the dialog moves focus back inside, and stays on the dialog when it has no button", async () => {
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
        <span>버튼 없음</span>
      </WorkflowConfirmDialogFrame>,
    );
    const node = dialog(mounted.container);
    try {
      // 초점이 프레임 밖(트리거)에 내려간 뒤 Tab — 프레임 안으로 되돌아온다.
      mounted.trigger.focus();
      expect(document.activeElement).toBe(mounted.trigger);
      pressKey(mounted.trigger, "Tab");
      expect(document.activeElement).toBe(node);
      // 포커스 가능 요소가 없으면 Tab(일반·Shift) 을 눌러도 프레임 자체에 머문다.
      pressKey(document, "Tab");
      expect(document.activeElement).toBe(node);
      pressKey(document.body, "Tab", true);
      expect(document.activeElement).toBe(node);
    } finally {
      await mounted.unmount();
    }
  });

  it("moves focus onto the dialog itself when the focused button disappears", async () => {
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
        <button type="button">확인</button>
      </WorkflowConfirmDialogFrame>,
    );
    const node = dialog(mounted.container);
    const button = node.querySelectorAll("button")[0]!;
    button.focus();
    expect(document.activeElement).toBe(button);
    try {
      // 실행 중 상태처럼 버튼이 사라진다 — 초점은 프레임 자체로 옮겨져 안에 머문다.
      await mounted.rerender(
        <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
          <span>복원하는 중입니다</span>
        </WorkflowConfirmDialogFrame>,
      );
      expect(document.activeElement).toBe(node);
    } finally {
      await mounted.unmount();
    }
  });

  it("with cancelDisabled, document Escape, dialog Escape and the overlay do not cancel", async () => {
    const onCancel = vi.fn();
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="제목" onCancel={onCancel} cancelDisabled>
        <span>복원하는 중입니다</span>
      </WorkflowConfirmDialogFrame>,
    );
    try {
      pressKey(document, "Escape");
      pressKey(dialog(mounted.container), "Escape");
      dialog(mounted.container).parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      expect(onCancel).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });
});

describe("WorkflowRestoreDialog — unchanged behaviour on the shared frame", () => {
  const summary = {
    id: "wf-1",
    name: "Archived flow",
    status: "archived",
  } as unknown as WorkflowSummary;

  it("still offers the two restore kinds and reports the chosen one", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const mounted = await mount(
      <WorkflowRestoreDialog workflow={summary} onCancel={onCancel} onConfirm={onConfirm} />,
    );
    const buttons = [...mounted.container.querySelectorAll("button")];
    const reusable = buttons.find((b) => b.textContent === "Restore as reusable");
    const manual = buttons.find((b) => b.textContent === "Restore as manual");
    expect(reusable).toBeDefined();
    expect(manual).toBeDefined();
    await act(async () => { reusable!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onConfirm).toHaveBeenCalledWith("reusable");
    await act(async () => { manual!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onConfirm).toHaveBeenCalledWith("manual");
    await mounted.unmount();
  });

  it("still cancels on Escape", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const mounted = await mount(
      <WorkflowRestoreDialog workflow={summary} onCancel={onCancel} onConfirm={onConfirm} />,
    );
    pressKey(document, "Escape");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    await mounted.unmount();
  });
});

// [S7-1 추가 재작업] 대화상자 "안"에서 시작한 keydown 은 프레임에서 끝난다 — 창/문서 버블의
//   전역 리스너(그래프 단축키의 Delete·팔레트의 Cmd+K)에 새어 들어가 뒤가 반응하는 결함의 검증.
//   실제 useGraphEditorShortcuts 훅과 CommandPalette 같은 형태의 문서 리스너를 마운트하고,
//   초점된 요소에서 Delete·Backspace·f·1·c·g·e·Cmd+K·Ctrl+K 를 누른다. 조합 중 키도 끊는다.
describe("WorkflowConfirmDialogFrame — keys pressed inside the dialog end at the dialog (extra rework)", () => {
  const INSIDE_KEYS = ["Delete", "Backspace", "f", "1", "c", "g", "e"] as const;

  it("keys pressed on the focused element inside the dialog reach no global listener and change nothing", async () => {
    const actions = graphShortcutActions();
    const palette = attachCommandPaletteFormListener();
    const io = recordBehindKeydown();
    const mounted = await mount(
      <div>
        <GraphEditorShortcutsProbe actions={actions} />
        <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
          <button type="button">확인</button>
        </WorkflowConfirmDialogFrame>
      </div>,
    );
    try {
      const node = dialog(mounted.container);
      // 초점된 버튼에서 누른다 — 이것이 결함의 경로다(Delete 로 단계 삭제, Cmd+K 로 팔레트).
      const button = node.querySelectorAll("button")[0]!;
      button.focus();
      expect(document.activeElement).toBe(button);
      for (const key of INSIDE_KEYS) pressKeyOn(button, key);
      pressKeyOn(button, "k", { metaKey: true });
      pressKeyOn(button, "k", { ctrlKey: true });
      // 초기 초점인 프레임 자체에서 눌러도 같다.
      node.focus();
      for (const key of INSIDE_KEYS) pressKeyOn(node, key);
      pressKeyOn(node, "k", { metaKey: true });
      expect(io.seen).toEqual([]);
      expectNoGlobalReaction(actions, palette);
    } finally {
      io.dispose();
      palette.dispose();
      await mounted.unmount();
    }
  });

  it("composing keys that start inside the dialog are stopped too", async () => {
    const actions = graphShortcutActions();
    const palette = attachCommandPaletteFormListener();
    const io = recordBehindKeydown();
    const mounted = await mount(
      <div>
        <GraphEditorShortcutsProbe actions={actions} />
        <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
          <button type="button">확인</button>
        </WorkflowConfirmDialogFrame>
      </div>,
    );
    try {
      const node = dialog(mounted.container);
      const button = node.querySelectorAll("button")[0]!;
      button.focus();
      pressKeyOn(button, "d", { isComposing: true });
      pressKeyOn(button, "k", { isComposing: true, metaKey: true });
      pressKeyOn(node, "Backspace", { isComposing: true });
      expect(io.seen).toEqual([]); // 조합 중 키도 프레임에서 끝난다.
      expectNoGlobalReaction(actions, palette);
    } finally {
      io.dispose();
      palette.dispose();
      await mounted.unmount();
    }
  });

  it("after the dialog closes the same keys work again", async () => {
    const actions = graphShortcutActions();
    const palette = attachCommandPaletteFormListener();
    const mounted = await mount(
      <div>
        <GraphEditorShortcutsProbe actions={actions} />
        <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
          <button type="button">확인</button>
        </WorkflowConfirmDialogFrame>
      </div>,
    );
    const node = dialog(mounted.container);
    const button = node.querySelectorAll("button")[0]!;
    button.focus();
    try {
      pressKeyOn(button, "Delete");
      pressKeyOn(button, "k", { metaKey: true });
      expectNoGlobalReaction(actions, palette); // 열려 있는 동안은 막힌다.
      // 대화상자가 닫힌다(프레임만 언마운트, 뒤의 그래프 단축키 훅은 그대로).
      await mounted.rerender(<div><GraphEditorShortcutsProbe actions={actions} /></div>);
      pressKeyOn(mounted.trigger, "Delete");
      expect(actions.onDeleteSelected).toHaveBeenCalledTimes(1);
      pressKeyOn(mounted.trigger, "f");
      expect(actions.onFitCanvas).toHaveBeenCalledTimes(1);
      pressKeyOn(mounted.trigger, "k", { metaKey: true });
      expect(palette.toggles()).toBe(1);
    } finally {
      palette.dispose();
      await mounted.unmount();
    }
  });

  it("Enter and Space on a focused button keep their default activation and stay inside the dialog", async () => {
    const io = recordBehindKeydown();
    const onConfirm = vi.fn();
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
        <button type="button" onClick={onConfirm}>확인</button>
      </WorkflowConfirmDialogFrame>,
    );
    const button = [...mounted.container.querySelectorAll("button")][0]!;
    button.focus();
    try {
      const enter = pressKeyOn(button, "Enter");
      const space = pressKeyOn(button, " ");
      // preventDefault 는 다루던 키(Escape·Tab)에만 쓴다 — 버튼 활성화 경로는 그대로다.
      expect(enter.defaultPrevented).toBe(false);
      expect(space.defaultPrevented).toBe(false);
      expect(io.seen).toEqual([]); // 전파만 끊는다 — 문서·창에는 도달하지 않는다.
      await act(async () => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      expect(onConfirm).toHaveBeenCalledTimes(1); // 클릭 활성화도 그대로 동작한다.
    } finally {
      io.dispose();
      await mounted.unmount();
    }
  });
});

describe("WorkflowRestoreDialog — keys pressed inside the dialog end at the dialog (extra rework)", () => {
  const INSIDE_KEYS = ["Delete", "Backspace", "f", "1", "c", "g", "e"] as const;
  const summary = {
    id: "wf-1",
    name: "Archived flow",
    status: "archived",
  } as unknown as WorkflowSummary;

  it("keys pressed inside the Restore archived workflow dialog change nothing and open nothing", async () => {
    const actions = graphShortcutActions();
    const palette = attachCommandPaletteFormListener();
    const io = recordBehindKeydown();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const mounted = await mount(
      <div>
        <GraphEditorShortcutsProbe actions={actions} />
        <WorkflowRestoreDialog workflow={summary} onCancel={onCancel} onConfirm={onConfirm} />
      </div>,
    );
    try {
      const node = dialog(mounted.container);
      const reusable = [...node.querySelectorAll("button")].find((b) => b.textContent === "Restore as reusable")!;
      reusable.focus();
      for (const key of INSIDE_KEYS) pressKeyOn(reusable, key);
      pressKeyOn(reusable, "k", { metaKey: true });
      pressKeyOn(reusable, "k", { ctrlKey: true });
      node.focus();
      pressKeyOn(node, "Delete");
      pressKeyOn(node, "k", { metaKey: true });
      expect(io.seen).toEqual([]);
      expectNoGlobalReaction(actions, palette);
      expect(onConfirm).not.toHaveBeenCalled();
      // Escape 규칙은 그대로다 — 대화상자 Escape 로 취소된다.
      pressKey(node, "Escape");
      expect(onCancel).toHaveBeenCalledTimes(1);
    } finally {
      io.dispose();
      palette.dispose();
      await mounted.unmount();
    }
  });
});
