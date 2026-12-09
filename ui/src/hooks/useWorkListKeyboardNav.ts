import { useEffect, useRef, useState, type RefObject } from "react";

const ISSUE_ROW_LINK_SELECTOR = "a[href*='/issues/']";
const OPEN_MODAL_SELECTOR =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"]';
const OPEN_POPOVER_SELECTOR = '[data-slot="popover-content"][data-state="open"]';
const INTERACTIVE_TARGET_SELECTOR =
  'button, a[href], [role="button"], [role="checkbox"], [role="menuitem"], [role="option"], [role="tab"], summary';

const STATUS_TRIGGER_SELECTOR = 'button[aria-label^="Change status"]';
const PRIORITY_TRIGGER_SELECTOR = 'button[aria-label^="Change priority"]';
const ASSIGNEE_TRIGGER_SELECTOR =
  'button[data-pw-assignee-trigger="true"], button[aria-haspopup="dialog"]:not([aria-label^="Change "])';
const ROW_CHECKBOX_SELECTOR = 'button[role="checkbox"]';

const G_CHORD_WINDOW_MS = 1000;

export interface UseWorkListKeyboardNavOptions {
  listRef: RefObject<HTMLElement | null>;
  canWrite?: boolean;
  issueLinkState?: unknown;
  onNavigate?: (path: string, options?: { state?: unknown }) => void;
  resetKey?: string | number;
  syncKey?: unknown;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (
    target instanceof HTMLElement &&
    (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)
  ) {
    return true;
  }
  return target instanceof Element && target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
}

function isModifierOnlyKey(key: string): boolean {
  return key === "Shift" || key === "Control" || key === "Meta" || key === "Alt";
}

function hasOpenOverlay(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.querySelector(OPEN_MODAL_SELECTOR) !== null ||
    document.querySelector(OPEN_POPOVER_SELECTOR) !== null
  );
}

function isInteractiveActivationTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INTERACTIVE_TARGET_SELECTOR) !== null;
}

/** Steps active row selection forward or backward, clamping at both ends. */
export function stepWorkRowSelection(paths: readonly string[], current: string | null, delta: 1 | -1): string | null {
  if (paths.length === 0) return null;
  const index = current ? paths.indexOf(current) : -1;
  if (index === -1) return delta === 1 ? (paths[0] ?? null) : (paths[paths.length - 1] ?? null);
  return paths[Math.min(paths.length - 1, Math.max(0, index + delta))] ?? null;
}

/**
 * Picks the first visible enabled button matching `selector` (`getClientRects().length > 0`),
 * falling back to `buttons.at(-1)` (desktop trigger rendered second inside `IssueRow`).
 */
export function findVisibleRowTrigger(container: Element, selector: string): HTMLButtonElement | null {
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(selector)).filter(
    (btn) => !btn.disabled && btn.getAttribute("aria-disabled") !== "true",
  );
  if (buttons.length === 0) return null;
  return buttons.find((btn) => btn.getClientRects().length > 0) ?? buttons.at(-1) ?? null;
}

function findRowCheckbox(activeRow: HTMLAnchorElement): HTMLButtonElement | null {
  const inside = findVisibleRowTrigger(activeRow, ROW_CHECKBOX_SELECTOR);
  if (inside) return inside;
  const parent = activeRow.parentElement;
  if (!parent) return null;
  // Support sibling checkbox inside a single-row wrapper without leaking across rows.
  const siblingRowLinks = parent.querySelectorAll(ISSUE_ROW_LINK_SELECTOR);
  if (siblingRowLinks.length !== 1) return null;
  return findVisibleRowTrigger(parent, ROW_CHECKBOX_SELECTOR);
}

function getRowLinks(root: HTMLElement | null): HTMLAnchorElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLAnchorElement>(ISSUE_ROW_LINK_SELECTOR));
}

function syncSelectedRowAttribute(root: HTMLElement | null, selectedPath: string | null, scrollIntoView: boolean) {
  for (const row of getRowLinks(root)) {
    if (selectedPath && row.getAttribute("href") === selectedPath) {
      row.setAttribute("data-pw-selected", "true");
      if (scrollIntoView) {
        row.scrollIntoView?.({ block: "nearest" });
      }
    } else {
      row.removeAttribute("data-pw-selected");
    }
  }
}

function findActiveRow(root: HTMLElement | null, selectedPath: string | null): HTMLAnchorElement | null {
  if (!root || !selectedPath) return null;
  const rows = getRowLinks(root);
  return (
    rows.find((row) => row.getAttribute("data-pw-selected") === "true") ??
    rows.find((row) => row.getAttribute("href") === selectedPath) ??
    null
  );
}

export function useWorkListKeyboardNav({
  listRef,
  canWrite = true,
  issueLinkState,
  onNavigate,
  resetKey,
  syncKey,
}: UseWorkListKeyboardNavOptions) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const selectedPathRef = useRef<string | null>(null);
  const optionsRef = useRef({ listRef, canWrite, issueLinkState, onNavigate });
  optionsRef.current = { listRef, canWrite, issueLinkState, onNavigate };

  useEffect(() => {
    selectedPathRef.current = null;
    setSelectedPath(null);
    syncSelectedRowAttribute(optionsRef.current.listRef.current, null, false);
  }, [resetKey]);

  useEffect(() => {
    syncSelectedRowAttribute(optionsRef.current.listRef.current, selectedPathRef.current, false);
  }, [selectedPath, syncKey]);

  useEffect(() => {
    let gChordActive = false;
    let gChordTimer: ReturnType<typeof setTimeout> | null = null;

    const clearGChord = () => {
      gChordActive = false;
      if (gChordTimer !== null) {
        clearTimeout(gChordTimer);
        gChordTimer = null;
      }
    };

    const updateSelection = (next: string | null, shouldScroll: boolean) => {
      selectedPathRef.current = next;
      syncSelectedRowAttribute(optionsRef.current.listRef.current, next, shouldScroll);
      setSelectedPath(next);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const { listRef: currentListRef, canWrite: writable, issueLinkState: linkState, onNavigate: navigate } =
        optionsRef.current;

      if (event.isComposing) return;

      if (isEditableTarget(event.target) || hasOpenOverlay()) {
        clearGChord();
        return;
      }

      if (event.defaultPrevented) {
        if (!isModifierOnlyKey(event.key)) clearGChord();
        return;
      }

      if (gChordActive) {
        if (isModifierOnlyKey(event.key)) return;
        clearGChord();
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "g" && !event.shiftKey && !event.repeat) {
        gChordActive = true;
        gChordTimer = setTimeout(clearGChord, G_CHORD_WINDOW_MS);
        return;
      }

      if (event.key === "Escape") {
        if (selectedPathRef.current !== null) {
          event.preventDefault();
          updateSelection(null, false);
        }
        return;
      }

      const root = currentListRef.current;
      if (!root) return;

      if (event.key === "Enter" && !event.shiftKey) {
        const currentPath = selectedPathRef.current;
        if (!currentPath || isInteractiveActivationTarget(event.target)) return;
        event.preventDefault();
        if (navigate) {
          navigate(currentPath, { state: linkState });
        } else {
          findActiveRow(root, currentPath)?.click();
        }
        return;
      }

      if (event.shiftKey) return;

      if (event.key === "j" || event.key === "k") {
        const paths = getRowLinks(root)
          .map((row) => row.getAttribute("href") ?? "")
          .filter(Boolean);
        if (paths.length === 0) return;
        event.preventDefault();
        const next = stepWorkRowSelection(paths, selectedPathRef.current, event.key === "j" ? 1 : -1);
        updateSelection(next, next !== selectedPathRef.current);
        return;
      }

      if (writable === false) return;

      const activeRow = findActiveRow(root, selectedPathRef.current);
      if (!activeRow) return;

      let trigger: HTMLButtonElement | null = null;
      if (event.key === "s") {
        trigger = findVisibleRowTrigger(activeRow, STATUS_TRIGGER_SELECTOR);
      } else if (event.key === "p") {
        trigger = findVisibleRowTrigger(activeRow, PRIORITY_TRIGGER_SELECTOR);
      } else if (event.key === "a") {
        trigger = findVisibleRowTrigger(activeRow, ASSIGNEE_TRIGGER_SELECTOR);
      } else if (event.key === "x") {
        trigger = findRowCheckbox(activeRow);
      }

      if (trigger) {
        event.preventDefault();
        trigger.click();
      }
    };

    // Window listener runs after document-level useKeyboardShortcuts so g+<key> chords preventDefault first.
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      clearGChord();
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  return { selectedPath };
}
