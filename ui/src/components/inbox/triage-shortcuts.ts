import { useEffect, useRef } from "react";

const OPEN_MODAL_SELECTOR =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"]';

export type InboxFilterSlot = 1 | 2 | 3 | 4;

export interface InboxTriageShortcutState<T> {
  keys: readonly string[];
  items: readonly T[];
  selectedKey: string | null;
  selectedIndex: number;
  hasBulkSelection: boolean;
  hasPickedItem: boolean;
  onSelectKey: (key: string) => void;
  onSelectFilterSlot: (slot: InboxFilterSlot) => void;
  onApprove: (item: T) => void;
  onArchive: (item: T, index: number) => void;
  onOpen: (item: T) => void;
  onRetry: (item: T) => boolean;
  onClearBulkSelection: () => void;
  onClearPickedItem: () => void;
}

/** True when global Inbox triage shortcuts must pause (open modal/alertdialog or editable target). */
export function isInboxTriageShortcutBlocked(target: EventTarget | null): boolean {
  if (typeof document !== "undefined" && document.querySelector(OPEN_MODAL_SELECTOR)) return true;
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable || el.getAttribute?.("contenteditable") === "true") return true;
  if (typeof el.tagName === "string" && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
  return Boolean(el.closest?.('[contenteditable="true"], [contenteditable=""]'));
}

function isInteractiveNonTriageTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== "function" || el.closest("[data-triage-key]")) return false;
  return Boolean(
    el.closest('a[href], button, [role="button"], [role="checkbox"], [role="tab"], [role="combobox"], [role="menuitem"]'),
  );
}

/** Compute Shift+click range selection across visible ordered triage keys. */
export function selectInboxRange(
  orderedKeys: readonly string[],
  anchorKey: string,
  targetKey: string,
  prev: ReadonlySet<string>,
): Set<string> {
  const start = orderedKeys.indexOf(anchorKey);
  const end = orderedKeys.indexOf(targetKey);
  const next = new Set(prev);
  if (start < 0 || end < 0) {
    if (next.has(targetKey)) next.delete(targetKey);
    else next.add(targetKey);
    return next;
  }
  const [from, to] = start <= end ? [start, end] : [end, start];
  for (let i = from; i <= to; i += 1) next.add(orderedKeys[i]!);
  return next;
}

/** Pure keyboard handler for Inbox triage shortcuts (`1–4`, `j`/`k`, `a`, `r`, `e`/`x`, `Enter`/`o`, `Esc`). */
export function handleInboxTriageKeyDown<T>(
  event: KeyboardEvent,
  state: InboxTriageShortcutState<T>,
): boolean {
  if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) {
    return false;
  }
  if (isInboxTriageShortcutBlocked(event.target)) return false;

  if (event.key === "Escape") {
    if (state.hasBulkSelection) {
      event.preventDefault();
      state.onClearBulkSelection();
      return true;
    }
    if (state.hasPickedItem) {
      event.preventDefault();
      state.onClearPickedItem();
      return true;
    }
    return false;
  }

  if (event.shiftKey) return false;

  if (event.key === "1" || event.key === "2" || event.key === "3" || event.key === "4") {
    event.preventDefault();
    state.onSelectFilterSlot(Number(event.key) as InboxFilterSlot);
    return true;
  }

  if (state.keys.length === 0) return false;
  const key = event.key.toLowerCase();

  if (key === "j" || key === "k") {
    event.preventDefault();
    const current = state.keys.indexOf(state.selectedKey ?? "");
    const nextIndex = (current + (key === "j" ? 1 : -1) + state.keys.length) % state.keys.length;
    state.onSelectKey(state.keys[nextIndex]!);
    return true;
  }

  const item = state.selectedIndex >= 0 ? state.items[state.selectedIndex] : null;
  if (!item) return false;

  if (key === "a") {
    event.preventDefault();
    state.onApprove(item);
    return true;
  }
  if (key === "e" || key === "x") {
    event.preventDefault();
    state.onArchive(item, state.selectedIndex);
    return true;
  }
  if (key === "o" || event.key === "Enter") {
    if (event.key === "Enter" && isInteractiveNonTriageTarget(event.target)) return false;
    event.preventDefault();
    state.onOpen(item);
    return true;
  }
  if (key === "r") {
    if (!state.onRetry(item)) return false;
    event.preventDefault();
    return true;
  }

  return false;
}

/** Bind Inbox keyboard triage shortcuts once on window, reading latest state via a ref. */
export function useInboxTriageShortcuts<T>(state: InboxTriageShortcutState<T>): void {
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      handleInboxTriageKeyDown(event, stateRef.current);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
