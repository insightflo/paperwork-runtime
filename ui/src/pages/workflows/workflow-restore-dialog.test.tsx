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

  it("lets keys that start inside the dialog through (typing, Enter)", async () => {
    const io = recordBehindKeydown();
    const onTyping = vi.fn();
    const mounted = await mount(
      <WorkflowConfirmDialogFrame title="제목" onCancel={() => {}}>
        <input aria-label="메모" onKeyDown={onTyping} />
        <button type="button">확인</button>
      </WorkflowConfirmDialogFrame>,
    );
    pressKey(mounted.container.querySelector("input")!, "a");
    expect(onTyping).toHaveBeenCalledTimes(1);
    const confirm = [...mounted.container.querySelectorAll("button")].find((b) => b.textContent === "확인")!;
    try {
      pressKey(confirm, "Enter");
      expect(io.seen).toContain("document:Enter"); // 안에서 시작한 키는 막히지 않는다.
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
