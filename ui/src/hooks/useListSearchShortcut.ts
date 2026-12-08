import { useEffect, useRef, type RefObject } from "react";

export interface UseListSearchShortcutOptions {
  value?: string;
  onClear?: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable=""], [contenteditable="true"]'));
}

function hasOpenDialog(): boolean {
  for (const el of document.querySelectorAll('[role="dialog"], [aria-modal="true"]')) {
    if (!el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true" && el.getAttribute("data-state") !== "closed") {
      return true;
    }
  }
  return false;
}

export function useListSearchShortcut(
  inputRef: RefObject<HTMLInputElement | null>,
  opts?: UseListSearchShortcutOptions,
): void {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      const input = inputRef.current;
      if (!input) return;

      if (e.key === "Escape" && document.activeElement === input) {
        if (optsRef.current?.value) {
          e.preventDefault();
          optsRef.current.onClear?.();
        } else {
          input.blur();
        }
        return;
      }

      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (isEditableTarget(e.target) || hasOpenDialog()) return;

      e.preventDefault();
      input.focus();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [inputRef]);
}
