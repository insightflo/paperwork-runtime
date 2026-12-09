// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useWorkListKeyboardNav } from "../hooks/useWorkListKeyboardNav";
import { KeyboardShortcutsDialog } from "../components/KeyboardShortcutsDialog";
import { ISSUES_TOOLBAR_CLASS } from "../components/IssuesListChrome";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;

interface HarnessProps {
  canWrite?: boolean;
  withGlobalShortcuts?: boolean;
  onNavigate?: (path: string, options?: { state?: unknown }) => void;
  onGlobalNavigate?: (path: string) => void;
  onStatusMobile?: () => void;
  onStatusDesktop?: () => void;
  onPriority?: () => void;
  onAssignee?: () => void;
  onCheckbox?: () => void;
  useFallbackAssigneeSelector?: boolean;
}

const LINK_STATE = { breadcrumbLabel: "Work", from: "/ACME/issues" };

function WorkListHarness({
  canWrite = true, withGlobalShortcuts = false, onNavigate, onGlobalNavigate,
  onStatusMobile, onStatusDesktop, onPriority, onAssignee, onCheckbox,
  useFallbackAssigneeSelector = false,
}: HarnessProps) {
  const listRef = useRef<HTMLDivElement>(null);
  useKeyboardShortcuts(withGlobalShortcuts ? { onNavigatePath: onGlobalNavigate } : {});
  useWorkListKeyboardNav({ listRef, canWrite, issueLinkState: LINK_STATE, onNavigate });

  return (
    <div>
      <input aria-label="Search work" />
      <div contentEditable="true" data-testid="editable" />
      <div ref={listRef} data-testid="list-root">
        <a href="/ACME/issues/WRK-1" data-testid="row-1">
          <span className="sm:hidden">
            <button type="button" aria-label="Change status: 대기" data-testid="status-mobile-1" onClick={onStatusMobile}>M</button>
          </span>
          <span className="hidden sm:inline-flex">
            <button type="button" aria-label="Change priority: Medium" data-testid="priority-1" onClick={onPriority}>P</button>
            <button type="button" aria-label="Change status: 대기" data-testid="status-desktop-1" onClick={onStatusDesktop}>D</button>
          </span>
          <button
            type="button"
            data-pw-assignee-trigger={useFallbackAssigneeSelector ? undefined : "true"}
            aria-haspopup="dialog"
            data-testid="assignee-1"
            onClick={onAssignee}
          >
            Assignee
          </button>
          <button type="button" role="checkbox" aria-checked="false" data-testid="checkbox-1" onClick={onCheckbox}>Select</button>
        </a>
        <a href="/ACME/issues/WRK-2" data-testid="row-2"><span>Row 2</span></a>
      </div>
    </div>
  );
}

function pressKey(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function mockRects(el: Element, count: number) {
  const list = Array.from({ length: count }, () => ({ x: 10, y: 10, width: 16, height: 16 })) as unknown as DOMRectList;
  Object.defineProperty(el, "getClientRects", { value: () => list, configurable: true });
}

beforeEach(() => {
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
});

async function mount(props: HarnessProps = {}) {
  await act(async () => root.render(<WorkListHarness {...props} />));
}

describe("useWorkListKeyboardNav (R2-06)", () => {
  it("navigates prefixed /ACME/issues/* rows with j/k, scrolls into view, clears on Esc, and opens on Enter", async () => {
    const onNavigate = vi.fn();
    await mount({ onNavigate });

    const row1 = host.querySelector<HTMLAnchorElement>('[data-testid="row-1"]')!;
    const row2 = host.querySelector<HTMLAnchorElement>('[data-testid="row-2"]')!;
    const scroll1 = vi.fn();
    const scroll2 = vi.fn();
    row1.scrollIntoView = scroll1;
    row2.scrollIntoView = scroll2;

    // ArrowDown must not hijack browser scrolling
    await act(async () => { pressKey(document.body, "ArrowDown"); });
    expect(row1.getAttribute("data-pw-selected")).toBeNull();

    // j selects row 1, then advances to row 2 and clears row 1
    await act(async () => { pressKey(document.body, "j"); });
    expect(row1.getAttribute("data-pw-selected")).toBe("true");
    expect(scroll1).toHaveBeenCalledWith({ block: "nearest" });

    await act(async () => { pressKey(document.body, "j"); });
    expect(row1.getAttribute("data-pw-selected")).toBeNull();
    expect(row2.getAttribute("data-pw-selected")).toBe("true");
    expect(scroll2).toHaveBeenCalledWith({ block: "nearest" });

    // k steps back to row 1, Enter opens with issueLinkState, Esc clears selection
    await act(async () => { pressKey(document.body, "k"); });
    expect(row1.getAttribute("data-pw-selected")).toBe("true");
    await act(async () => { pressKey(document.body, "Enter"); });
    expect(onNavigate).toHaveBeenCalledWith("/ACME/issues/WRK-1", { state: LINK_STATE });
    await act(async () => { pressKey(document.body, "Escape"); });
    expect(row1.getAttribute("data-pw-selected")).toBeNull();
  });

  it("triggers visible s/p/a/x inline controls on active row and falls back to desktop status button when rects are empty", async () => {
    const handlers = {
      onStatusMobile: vi.fn(), onStatusDesktop: vi.fn(), onPriority: vi.fn(), onAssignee: vi.fn(), onCheckbox: vi.fn(),
    };
    await mount({ ...handlers, useFallbackAssigneeSelector: true });

    await act(async () => {
      for (const key of ["j", "s", "p", "a", "x"]) pressKey(document.body, key);
    });
    expect(handlers.onStatusMobile).not.toHaveBeenCalled();
    expect(handlers.onStatusDesktop).toHaveBeenCalledTimes(1);
    expect(handlers.onPriority).toHaveBeenCalledTimes(1);
    expect(handlers.onAssignee).toHaveBeenCalledTimes(1);
    expect(handlers.onCheckbox).toHaveBeenCalledTimes(1);

    mockRects(host.querySelector('[data-testid="status-mobile-1"]')!, 1);
    mockRects(host.querySelector('[data-testid="status-desktop-1"]')!, 0);
    await act(async () => { pressKey(document.body, "s"); });
    expect(handlers.onStatusMobile).toHaveBeenCalledTimes(1);
    expect(handlers.onStatusDesktop).toHaveBeenCalledTimes(1);
  });

  it("blocks inline s/p/a/x in read-only mode (canWrite=false) while keeping j/k/Enter navigation", async () => {
    const onNavigate = vi.fn();
    const handlers = { onStatusDesktop: vi.fn(), onPriority: vi.fn(), onAssignee: vi.fn(), onCheckbox: vi.fn() };
    await mount({ canWrite: false, onNavigate, ...handlers });

    await act(async () => {
      for (const key of ["j", "s", "p", "a", "x", "Enter"]) pressKey(document.body, key);
    });
    expect(handlers.onStatusDesktop).not.toHaveBeenCalled();
    expect(handlers.onPriority).not.toHaveBeenCalled();
    expect(handlers.onAssignee).not.toHaveBeenCalled();
    expect(handlers.onCheckbox).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledWith("/ACME/issues/WRK-1", { state: LINK_STATE });
  });

  it("suppresses shortcuts during g-prefix chords, open modals/popovers, editable inputs, and modifiers", async () => {
    vi.useFakeTimers();
    const onGlobalNavigate = vi.fn();
    const onStatusDesktop = vi.fn();
    const onAssignee = vi.fn();
    const onCheckbox = vi.fn();
    await mount({ withGlobalShortcuts: true, onGlobalNavigate, onStatusDesktop, onAssignee, onCheckbox });
    await act(async () => { pressKey(document.body, "j"); });

    // Valid g+s / g+a navigate via useKeyboardShortcuts without firing s/a
    await act(async () => {
      for (const key of ["g", "s", "g", "a"]) pressKey(document.body, key);
    });
    expect(onGlobalNavigate).toHaveBeenNthCalledWith(1, "/company/settings");
    expect(onGlobalNavigate).toHaveBeenNthCalledWith(2, "/agents");
    expect(onStatusDesktop).not.toHaveBeenCalled();
    expect(onAssignee).not.toHaveBeenCalled();

    // Invalid g+x never misfires x; after 1000ms timeout x works again
    await act(async () => { pressKey(document.body, "g"); pressKey(document.body, "x"); });
    expect(onCheckbox).not.toHaveBeenCalled();
    await act(async () => { pressKey(document.body, "g"); vi.advanceTimersByTime(1001); pressKey(document.body, "x"); });
    expect(onCheckbox).toHaveBeenCalledTimes(1);

    // Open popover, open modal, editable target, modifiers, isComposing, and "/" are ignored
    const popover = document.createElement("div");
    popover.setAttribute("data-slot", "popover-content");
    popover.setAttribute("data-state", "open");
    document.body.append(popover);
    await act(async () => { pressKey(document.body, "s"); });
    popover.remove();

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("data-state", "open");
    document.body.append(modal);
    await act(async () => { pressKey(document.body, "s"); });
    modal.remove();

    await act(async () => {
      pressKey(host.querySelector("input")!, "s");
      pressKey(host.querySelector('[data-testid="editable"]')!, "s");
      pressKey(document.body, "s", { ctrlKey: true });
      pressKey(document.body, "s", { isComposing: true });
    });
    expect(onStatusDesktop).not.toHaveBeenCalled();
    expect(pressKey(document.body, "/").defaultPrevented).toBe(false);
  });

  it("documents S/P/A/X triage shortcuts in KeyboardShortcutsDialog and enforces sticky/density/semantic chrome contracts", async () => {
    await act(async () => root.render(<KeyboardShortcutsDialog open onOpenChange={() => {}} />));
    const dialogText = document.body.querySelector('[data-shortcuts-dialog="true"]')?.textContent ?? "";
    expect(dialogText).toContain("Lists & Triage");
    expect(dialogText).toContain("Change status on active row");
    expect(dialogText).toContain("Change priority on active row");
    expect(dialogText).toContain("Assign active row");
    expect(dialogText).toContain("Toggle row selection");
    expect(dialogText).not.toContain("/goals");
    expect(dialogText).not.toContain("Goals");

    const issuesSource = readFileSync(resolve(import.meta.dirname, "../pages/Issues.tsx"), "utf8");
    expect(issuesSource).toContain("${ISSUES_TOOLBAR_CLASS} overflow-clip");
    expect(ISSUES_TOOLBAR_CLASS).toContain("a[href*='/issues/']");
    expect(ISSUES_TOOLBAR_CLASS).not.toContain("a[href^='/issues']");
    expect(ISSUES_TOOLBAR_CLASS).toContain("[data-pw-selected=true]");
    expect(ISSUES_TOOLBAR_CLASS).toContain('[data-density="compact"]');
    expect(ISSUES_TOOLBAR_CLASS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
