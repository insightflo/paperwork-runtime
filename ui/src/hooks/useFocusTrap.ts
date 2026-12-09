import { useEffect, useRef, type RefObject } from "react";

export interface UseFocusTrapOptions {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onClose?: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

const FOCUSABLE_SELECTOR =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, summary, [contenteditable="true"], [contenteditable=""], [tabindex]:not([tabindex="-1"])';

function focusSafely(element: HTMLElement | null | undefined) {
  if (!element || typeof element.focus !== "function") return;
  try {
    element.focus({ preventScroll: true });
  } catch {
    element.focus();
  }
}

function isElementFocusable(element: HTMLElement): boolean {
  if (element.tabIndex < 0 || element.hasAttribute("disabled") || element.hasAttribute("hidden")) return false;
  if (element.closest("[hidden], [inert]")) return false;
  if (element.style.display === "none" || element.style.visibility === "hidden") return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementFocusable);
}

/** Traps Tab/Shift+Tab inside an overlay, closes on Escape, and restores focus on close/unmount. */
export function useFocusTrap({ open, containerRef, onClose, initialFocusRef }: UseFocusTrapOptions): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;

    const activeBeforeOpen = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousFocus = activeBeforeOpen && !container.contains(activeBeforeOpen) ? activeBeforeOpen : null;
    let addedFallbackTabIndex = false;
    const ensureContainerFocusable = () => {
      if (!container.hasAttribute("tabindex")) {
        container.setAttribute("tabindex", "-1");
        addedFallbackTabIndex = true;
      }
    };

    const preferred = initialFocusRef?.current;
    const initialTarget =
      preferred && container.contains(preferred) ? preferred : (getFocusableElements(container)[0] ?? null);
    if (initialTarget) {
      focusSafely(initialTarget);
    } else {
      ensureContainerFocusable();
      focusSafely(container);
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        if (onCloseRef.current) {
          event.preventDefault();
          onCloseRef.current();
        }
        return;
      }
      if (event.key !== "Tab") return;

      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        event.preventDefault();
        ensureContainerFocusable();
        focusSafely(container);
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      const outsideOrRoot = active === container || !container.contains(active);

      if (event.shiftKey && (active === first || outsideOrRoot)) {
        event.preventDefault();
        focusSafely(last);
      } else if (!event.shiftKey && (active === last || outsideOrRoot)) {
        event.preventDefault();
        focusSafely(first);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      if (addedFallbackTabIndex) container.removeAttribute("tabindex");
      const current = document.activeElement;
      if ((!current || current === document.body || container.contains(current)) && previousFocus?.isConnected) {
        focusSafely(previousFocus);
      }
    };
  }, [open, containerRef, initialFocusRef]);
}
