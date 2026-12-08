import { useEffect, useRef } from "react";

const OPEN_MODAL_SELECTOR =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"]';
const SHORTCUTS_DIALOG_ATTR = "data-shortcuts-dialog";
const CHORD_TIMEOUT_MS = 1000;

export const GO_TO_CHORD_PATHS = {
  d: "/dashboard",
  m: "/missions",
  i: "/issues",
  n: "/inbox",
  h: "/human-operator",
  a: "/agents",
  w: "/workflows",
  t: "/channels",
  s: "/company/settings",
} as const;

export type GoToChordKey = keyof typeof GO_TO_CHORD_PATHS;

export interface ShortcutHandlers {
  onNewIssue?: () => void;
  onToggleSidebar?: () => void;
  onTogglePanel?: () => void;
  onNavigateWorkspace?: (index: 1 | 2 | 3 | 4 | 5) => void;
  onNavigatePath?: (path: string) => void;
  onOpenShortcuts?: () => void;
  shortcutsOpen?: boolean;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) {
    return true;
  }
  return target instanceof Element && target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
}

function getOpenModals(): Element[] {
  return typeof document === "undefined" ? [] : Array.from(document.querySelectorAll(OPEN_MODAL_SELECTOR));
}

function isModifierOnlyKey(key: string): boolean {
  return key === "Shift" || key === "Control" || key === "Meta" || key === "Alt";
}

export function useKeyboardShortcuts(handlers: ShortcutHandlers) {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    let pendingPrefix: "g" | null = null;
    let chordTimer: ReturnType<typeof setTimeout> | null = null;
    const clearChord = () => {
      pendingPrefix = null;
      if (chordTimer !== null) {
        clearTimeout(chordTimer);
        chordTimer = null;
      }
    };

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      if (isEditableTarget(e.target)) {
        clearChord();
        return;
      }

      const current = handlersRef.current;
      const openModals = getOpenModals();
      if (openModals.length > 0) {
        clearChord();
        const onlyShortcutsDialog = openModals.every((el) => el.hasAttribute(SHORTCUTS_DIALOG_ATTR));
        if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey && onlyShortcutsDialog) {
          e.preventDefault();
          current.onOpenShortcuts?.();
        }
        return;
      }

      if (pendingPrefix === "g") {
        if (isModifierOnlyKey(e.key)) return;
        clearChord();
        if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
          const path = GO_TO_CHORD_PATHS[e.key.toLowerCase() as GoToChordKey];
          if (path) {
            e.preventDefault();
            current.onNavigatePath?.(path);
          }
        }
        return;
      }

      if (e.key === "g" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.repeat) {
        pendingPrefix = "g";
        chordTimer = setTimeout(clearChord, CHORD_TIMEOUT_MS);
        return;
      }

      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        current.onOpenShortcuts?.();
        return;
      }

      if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4" || e.key === "5") {
          e.preventDefault();
          current.onNavigateWorkspace?.(Number(e.key) as 1 | 2 | 3 | 4 | 5);
          return;
        }
      }

      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === "c") {
          e.preventDefault();
          current.onNewIssue?.();
        } else if (e.key === "[") {
          e.preventDefault();
          current.onToggleSidebar?.();
        } else if (e.key === "]") {
          e.preventDefault();
          current.onTogglePanel?.();
        }
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      clearChord();
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);
}
