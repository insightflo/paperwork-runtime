import { useEffect, useId, useRef, type CSSProperties, type JSX, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { WorkflowRestoreKind, WorkflowSummary } from "./workflow-page-types.js";
import { buttonStyle, mutedTextStyle, primaryButtonStyle } from "./workflow-page-styles.js";

const FOCUSABLE_SELECTOR =
  "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";
const FOCUS_RING_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const workflowConfirmOverlayStyle: CSSProperties = {
  position: "fixed", inset: 0, zIndex: 60, display: "grid", placeItems: "center",
  padding: "24px", background: "rgb(var(--pw-token-sheet-shadow-rgb) / 0.62)",
};

const workflowConfirmDialogStyle: CSSProperties = {
  display: "grid", gap: "12px", width: "min(520px, 100%)", padding: "16px",
  border: "1px solid var(--pw-token-border)", borderRadius: "10px",
  background: "var(--pw-token-bg-surface)", boxShadow: "0 18px 48px rgb(var(--pw-token-sheet-shadow-rgb) / 0.36)",
};

const workflowConfirmActionsStyle: CSSProperties = {
  display: "flex", justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap", gap: "8px",
};

export function WorkflowRestoreDialog({
  workflow, onCancel, onConfirm,
}: {
  workflow: WorkflowSummary;
  onCancel: () => void;
  onConfirm: (kind: WorkflowRestoreKind) => void;
}): JSX.Element {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<Element | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    previousFocusRef.current = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    if (previousOverflow !== "hidden") document.body.style.overflow = "hidden";
    dialogRef.current?.focus();
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      onCancelRef.current();
    };
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => {
      document.removeEventListener("keydown", onDocumentKeyDown);
      if (previousOverflow !== "hidden") document.body.style.overflow = previousOverflow;
      if (previousFocusRef.current instanceof HTMLElement && previousFocusRef.current.isConnected) {
        previousFocusRef.current.focus();
      }
    };
  }, []);

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    const focusables = dialog?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    if (!dialog || !focusables || focusables.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || active === dialog || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || active === dialog || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      key="restore-workflow-confirm"
      style={workflowConfirmOverlayStyle}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={FOCUS_RING_CLASS}
        style={workflowConfirmDialogStyle}
        onKeyDown={handleKeyDown}
      >
        <div style={{ display: "grid", gap: "4px" }}>
          <strong id={titleId} style={{ fontSize: "15px", color: "var(--pw-token-text-primary)" }}>
            Restore archived workflow
          </strong>
          <span style={{ ...mutedTextStyle, fontSize: "12px", lineHeight: 1.45 }}>
            Choose how to classify "{workflow.name}" when it becomes active again.
          </span>
        </div>
        <div style={{ display: "grid", gap: "6px" }}>
          <span style={{ ...mutedTextStyle, fontSize: "12px" }}>
            Reusable workflows appear with normal saved procedures. Manual workflows stay grouped with one-off mission plans.
          </span>
        </div>
        <div style={workflowConfirmActionsStyle}>
          <button type="button" className={FOCUS_RING_CLASS} style={buttonStyle} onClick={() => onCancel()}>Cancel</button>
          <button type="button" className={FOCUS_RING_CLASS} style={primaryButtonStyle} onClick={() => onConfirm("reusable")}>Restore as reusable</button>
          <button type="button" className={FOCUS_RING_CLASS} style={primaryButtonStyle} onClick={() => onConfirm("manual")}>Restore as manual</button>
        </div>
      </div>
    </div>
  );
}
