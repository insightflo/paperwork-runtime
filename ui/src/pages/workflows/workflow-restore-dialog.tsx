import { useEffect, useId, useRef, type CSSProperties, type JSX, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { WorkflowRestoreKind, WorkflowSummary } from "./workflow-page-types.js";
import { buttonStyle, mutedTextStyle, primaryButtonStyle } from "./workflow-page-styles.js";

const FOCUSABLE_SELECTOR = "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";
const FOCUS_RING_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const workflowConfirmOverlayStyle: CSSProperties = { position: "fixed", inset: 0, zIndex: 60, display: "grid", placeItems: "center", padding: "24px", background: "rgb(var(--pw-token-sheet-shadow-rgb) / 0.62)" };
const workflowConfirmDialogStyle: CSSProperties = { display: "grid", gap: "12px", width: "min(520px, 100%)", padding: "16px", border: "1px solid var(--pw-token-border)", borderRadius: "10px", background: "var(--pw-token-bg-surface)", boxShadow: "0 18px 48px rgb(var(--pw-token-sheet-shadow-rgb) / 0.36)" };
const workflowConfirmActionsStyle: CSSProperties = { display: "flex", justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap", gap: "8px" };

/** [S7-1 U2/R2/추가 재작업] 확인 대화상자 프레임(초점 trap·Escape·오버레이) — 두 확인 대화상자가 공유한다.
 *   밖에서 시작한 keydown 은 창 캡처 단계에서 끊고(그래프 Delete·팔레트 Cmd+K 금지), 안의 모든 키(조합
 *   중 포함)는 프레임에서 끝난다(전파만 끊는다). Tab 은 문서 수준에서 프레임 안으로 되돌리며, 버튼이
 *   없거나 사라지면 초점은 프레임 자체에 머문다. cancelDisabled(실행 중·갱신 실패)엔 닫히지 않는다. */
export function WorkflowConfirmDialogFrame({ title, subtitle, onCancel, cancelDisabled = false, children }: {
  title: string; subtitle?: string; onCancel: () => void; cancelDisabled?: boolean; children: ReactNode;
}): JSX.Element {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<Element | null>(null);
  const onCancelRef = useRef(onCancel); onCancelRef.current = onCancel;
  const cancelDisabledRef = useRef(cancelDisabled); cancelDisabledRef.current = cancelDisabled;

  function focusInside(shiftKey: boolean): void {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
    (focusables.length === 0 ? dialog : (shiftKey ? focusables[focusables.length - 1]! : focusables[0]!)).focus();
  }

  useEffect(() => {
    previousFocusRef.current = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    if (previousOverflow !== "hidden") document.body.style.overflow = "hidden";
    dialogRef.current?.focus();
    const onKeyDownCapture = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || event.isComposing) return;
      const target = event.target;
      if (target instanceof Node && dialog.contains(target)) return; // 안의 키는 그대로 둔다.
      event.stopPropagation(); // 밖의 키는 캡처 단계에서 끊는다 — 뒤가 반응하지 않는다.
      if (event.key === "Escape") {
        if (!cancelDisabledRef.current) { event.preventDefault(); onCancelRef.current(); }
      } else if (event.key === "Tab") {
        event.preventDefault(); // 문서 수준 Tab 처리 — 초점을 프레임 안으로 되돌린다.
        focusInside(event.shiftKey);
      }
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      if (previousOverflow !== "hidden") document.body.style.overflow = previousOverflow;
      if (previousFocusRef.current instanceof HTMLElement && previousFocusRef.current.isConnected) {
        previousFocusRef.current.focus();
      }
    };
  }, []);

  // [R2] 초점 유지 — 버튼이 사라져 초점이 프레임 밖으로 내려가면 프레임 자체가 받는다.
  useEffect(() => {
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (dialog && !(active instanceof Node && dialog.contains(active))) dialog.focus();
  });

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    event.stopPropagation(); // [추가 재작업] 안의 모든 keydown(조합 중 포함)은 프레임에서 끝난다 — 전파만 끊는다.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (!cancelDisabled) onCancel();
      return;
    }
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    const focusables = dialog ? [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)] : [];
    if (!dialog || focusables.length === 0) { event.preventDefault(); return; }
    const active = document.activeElement;
    const outside = !(active instanceof Node && dialog.contains(active));
    const atEdge = event.shiftKey
      ? active === focusables[0] || active === dialog || outside
      : active === focusables[focusables.length - 1] || active === dialog || outside;
    if (!atEdge) return;
    event.preventDefault();
    focusInside(event.shiftKey);
  }

  return (
    <div key="workflow-confirm-overlay" style={workflowConfirmOverlayStyle}
      onMouseDown={(event) => { if (event.target === event.currentTarget && !cancelDisabled) onCancel(); }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
        className={FOCUS_RING_CLASS} style={workflowConfirmDialogStyle} onKeyDown={handleKeyDown}>
        <div style={{ display: "grid", gap: "4px" }}>
          <strong id={titleId} style={{ fontSize: "15px", color: "var(--pw-token-text-primary)" }}>{title}</strong>
          {subtitle ? <span style={{ ...mutedTextStyle, fontSize: "12px", lineHeight: 1.45 }}>{subtitle}</span> : null}
        </div>
        {children}
      </div>
    </div>
  );
}

export function WorkflowRestoreDialog({ workflow, onCancel, onConfirm }: {
  workflow: WorkflowSummary; onCancel: () => void; onConfirm: (kind: WorkflowRestoreKind) => void;
}): JSX.Element {
  return (
    <WorkflowConfirmDialogFrame
      title="Restore archived workflow"
      subtitle={`Choose how to classify "${workflow.name}" when it becomes active again.`}
      onCancel={onCancel}
    >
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
    </WorkflowConfirmDialogFrame>
  );
}
