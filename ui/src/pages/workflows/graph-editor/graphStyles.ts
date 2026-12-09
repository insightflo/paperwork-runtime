// [파일 목적] 워크플로우 그래프 에디터 전용 스타일 상수/팩토리 모음.
// Workflows.tsx에서 기계적 분리(phase 3 step 1)된 선언들을 모아둔다.
// [주의] 여기서는 비주얼 스타일만 다룬다. 상태 타입/헬퍼 함수는 graphUiUtils.ts 참고.
import type { CSSProperties } from "react";
import { buttonDisabledStyle, buttonStyle } from "../workflow-page-styles.js";
import type { WorkflowGraphFocusLensTone, WorkflowGraphPaletteNodeKind } from "../workflow-graph.js";

export const graphShellStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  gridTemplateRows: "minmax(0, 1fr) auto",
  alignItems: "stretch",
  minHeight: "480px",
  height: "calc(100dvh - 140px)",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "8px",
  overflow: "visible",
  background: "var(--pw-token-surface-25d-bg)",
};

export const graphWorkbenchMainStyle: CSSProperties = {
  display: "grid",
  gridTemplateRows: "minmax(0, 1fr) auto",
  minWidth: 0,
  minHeight: 0,
};

export const graphWorkbenchResizeHandleStyle: CSSProperties = {
  height: "12px",
  cursor: "ns-resize",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "color-mix(in srgb, var(--pw-token-border-strong) 60%, var(--pw-token-surface-25d-bg))",
  borderTop: "1px solid var(--pw-token-border)",
  userSelect: "none",
};

export const graphDetailsDialogBackdropStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 60,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "24px",
  background: "rgb(var(--pw-token-sheet-shadow-rgb) / 0.72)",
};

export const graphDetailsDialogStyle: CSSProperties = {
  display: "grid",
  gridTemplateRows: "auto minmax(0, 1fr)",
  width: "min(960px, 94vw)",
  maxHeight: "min(760px, 86dvh)",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "10px",
  background: "var(--pw-token-surface-25d-bg)",
  boxShadow: "0 24px 64px rgb(var(--pw-token-sheet-shadow-rgb) / 0.48)",
  overflow: "hidden",
};

export const graphInspectorResizeHandleStyle: CSSProperties = {
  width: "8px",
  minWidth: "8px",
  cursor: "col-resize",
  background: "color-mix(in srgb, var(--pw-token-border-strong) 72%, var(--pw-token-surface-25d-bg))",
  borderLeft: "1px solid var(--pw-token-border)",
  borderRight: "1px solid var(--pw-token-border)",
  touchAction: "none",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};

export const graphStatusStripStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) auto",
  alignItems: "center",
  gap: "10px",
  padding: "9px 10px",
  borderTop: "1px solid var(--pw-token-border)",
  background: "color-mix(in srgb, var(--pw-token-bg-surface) 72%, var(--pw-token-surface-25d-bg))",
};

export const graphCanvasStyle: CSSProperties = {
  position: "relative",
  minHeight: "360px",
  height: "100%",
  overflow: "hidden",
  background: "linear-gradient(90deg, color-mix(in srgb, var(--pw-token-border-strong) 22%, transparent) 1px, transparent 1px), linear-gradient(180deg, color-mix(in srgb, var(--pw-token-border-strong) 22%, transparent) 1px, transparent 1px), var(--pw-token-surface-25d-bg)",
  backgroundSize: "28px 28px",
};

export const graphCanvasToolDockBaseStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
  width: "fit-content",
  padding: "4px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "8px",
  background: "color-mix(in srgb, var(--pw-token-bg-surface) 92%, transparent)",
  boxShadow: "0 6px 20px rgb(var(--pw-token-sheet-shadow-rgb) / 0.22)",
};

export const graphCanvasEditToolLayerStyle: CSSProperties = {
  position: "absolute",
  top: "10px",
  right: "10px",
  zIndex: 10,
  display: "flex",
  justifyContent: "flex-end",
  pointerEvents: "none",
};

export const graphCanvasViewToolLayerStyle: CSSProperties = {
  position: "absolute",
  right: "10px",
  bottom: "10px",
  zIndex: 10,
  display: "flex",
  justifyContent: "flex-end",
  pointerEvents: "none",
};

export const graphCanvasEditToolDockStyle: CSSProperties = {
  ...graphCanvasToolDockBaseStyle,
  pointerEvents: "auto",
};

export const graphCanvasViewToolDockStyle: CSSProperties = {
  ...graphCanvasToolDockBaseStyle,
  pointerEvents: "auto",
};

export const graphCanvasToolGroupStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  padding: "2px",
  border: "1px solid color-mix(in srgb, var(--pw-token-border-strong) 70%, transparent)",
  borderRadius: "7px",
  background: "color-mix(in srgb, var(--pw-token-surface-25d-bg) 76%, transparent)",
};

export const graphCanvasToolLabelStyle: CSSProperties = {
  padding: "0 5px",
  color: "var(--pw-token-text-muted)",
  fontSize: "10px",
  fontWeight: 800,
  textTransform: "uppercase",
  whiteSpace: "nowrap",
};

export const graphCanvasToolButtonStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "28px",
  height: "28px",
  padding: 0,
  border: "1px solid color-mix(in srgb, var(--pw-token-border-strong) 82%, transparent)",
  borderRadius: "7px",
  background: "var(--pw-token-surface-25d-bg)",
  color: "var(--pw-token-text-primary)",
  fontSize: "12px",
  fontWeight: 800,
  cursor: "pointer",
};

export const graphContextMenuStyle: CSSProperties = {
  position: "fixed",
  zIndex: 40,
  display: "grid",
  gap: "3px",
  minWidth: "176px",
  padding: "5px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "8px",
  background: "var(--pw-token-bg-surface)",
  boxShadow: "0 10px 28px rgb(var(--pw-token-sheet-shadow-rgb) / 0.34)",
};

export const graphContextMenuButtonStyle: CSSProperties = {
  width: "100%",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "10px",
  padding: "7px 8px",
  border: "0",
  borderRadius: "6px",
  background: "transparent",
  color: "var(--pw-token-text-primary)",
  fontSize: "12px",
  textAlign: "left",
  cursor: "pointer",
};

export const graphSidebarStyle: CSSProperties = {
  display: "grid",
  gap: "10px",
  alignContent: "start",
  padding: "12px",
  background: "var(--pw-token-surface-25d-bg)",
  overflow: "auto",
  minHeight: 0,
};

export const graphInspectorSectionStyle: CSSProperties = {
  display: "grid",
  gap: "8px",
  paddingBottom: "8px",
  borderBottom: "1px solid var(--pw-token-border)",
};

// [주의] focus-lens 톤 색상 함수는 아래 여러 스타일 팩토리가 의존하므로 같은 파일에 둔다.
export function workflowGraphFocusLensToneColor(tone: WorkflowGraphFocusLensTone): string {
  if (tone === "success") return "var(--pw-token-success)";
  if (tone === "warning") return "var(--pw-token-warning)";
  if (tone === "danger") return "var(--pw-token-danger)";
  if (tone === "info") return "var(--pw-token-info-text)";
  return "var(--pw-token-text-muted)";
}

export const workflowGraphFocusLensMetricStyle = (tone: WorkflowGraphFocusLensTone): CSSProperties => {
  const color = workflowGraphFocusLensToneColor(tone);
  return {
    display: "grid",
    gap: "3px",
    minWidth: 0,
    padding: "7px",
    borderLeft: `2px solid ${color}`,
    background: `color-mix(in srgb, ${color} 5%, var(--pw-token-surface-25d-bg))`,
  };
};

export const workflowGraphTestDrawerStyle = (tone: WorkflowGraphFocusLensTone): CSSProperties => {
  const color = workflowGraphFocusLensToneColor(tone);
  return {
    display: "grid",
    gap: "9px",
    padding: "9px",
    border: `1px solid color-mix(in srgb, ${color} 34%, var(--pw-token-border))`,
    borderRadius: "8px",
    background: `color-mix(in srgb, ${color} 5%, var(--pw-token-surface-25d-bg))`,
  };
};

export const workflowGraphTestDrawerModeStyle = (tone: WorkflowGraphFocusLensTone): CSSProperties => {
  const color = workflowGraphFocusLensToneColor(tone);
  return {
    display: "grid",
    gap: "4px",
    minWidth: 0,
    padding: "7px",
    border: `1px solid color-mix(in srgb, ${color} 28%, var(--pw-token-border))`,
    borderRadius: "7px",
    background: `color-mix(in srgb, ${color} 4%, transparent)`,
  };
};

export const workflowGraphStructurePaletteStyle = (tone: WorkflowGraphFocusLensTone): CSSProperties => {
  const color = workflowGraphFocusLensToneColor(tone);
  return {
    display: "grid",
    gap: "8px",
    padding: "9px",
    border: `1px solid color-mix(in srgb, ${color} 32%, var(--pw-token-border))`,
    borderRadius: "8px",
    background: `color-mix(in srgb, ${color} 5%, var(--pw-token-surface-25d-bg))`,
  };
};

export const workflowGraphStructureActionStyle = (tone: WorkflowGraphFocusLensTone, disabled = false): CSSProperties => {
  const color = workflowGraphFocusLensToneColor(tone);
  return {
    ...buttonStyle,
    display: "grid",
    gap: "3px",
    justifyContent: "stretch",
    alignContent: "start",
    minHeight: "54px",
    padding: "7px",
    textAlign: "left",
    borderColor: `color-mix(in srgb, ${color} 24%, var(--pw-token-border))`,
    background: `color-mix(in srgb, ${color} 4%, var(--pw-token-surface-25d-bg))`,
    ...(disabled ? buttonDisabledStyle : {}),
  };
};

export const graphNodeStyle = (selected: boolean, kind: string, matched = false, inSelection = false): CSSProperties => ({
  position: "absolute",
  width: "172px",
  minHeight: "76px",
  padding: "10px",
  border: selected
    ? "2px solid color-mix(in srgb, var(--pw-token-text-primary) 62%, transparent)"
    : matched
      ? "2px solid var(--pw-token-warning)"
      : inSelection
        ? "2px solid var(--pw-token-success)"
      : "1px solid var(--pw-token-border)",
  borderRadius: "8px",
  background: kind === "if"
    ? "color-mix(in srgb, var(--pw-token-warning) 16%, var(--pw-token-bg-surface))"
    : kind === "complete"
      ? "color-mix(in srgb, var(--pw-token-success) 14%, var(--pw-token-bg-surface))"
    : kind === "tool"
    ? "color-mix(in srgb, var(--pw-token-span-tool) 16%, var(--pw-token-bg-surface))"
    : kind === "group"
      ? "color-mix(in srgb, var(--pw-token-span-model) 16%, var(--pw-token-bg-surface))"
    : "var(--pw-token-bg-surface)",
  color: "var(--pw-token-text-primary)",
  boxShadow: selected
    ? "0 0 0 3px color-mix(in srgb, var(--pw-token-text-primary) 10%, transparent)"
    : matched
      ? "0 0 0 3px color-mix(in srgb, var(--pw-token-warning) 18%, transparent)"
      : inSelection
        ? "0 0 0 3px color-mix(in srgb, var(--pw-token-success) 14%, transparent)"
      : "none",
  cursor: "pointer",
  textAlign: "left",
});

export const graphNodeHandleBaseStyle: CSSProperties = {
  position: "absolute",
  top: "50%",
  width: "14px",
  height: "14px",
  border: "2px solid var(--pw-token-surface-25d-bg)",
  borderRadius: "999px",
  transform: "translateY(-50%)",
  boxShadow: "0 0 0 1px color-mix(in srgb, var(--pw-token-accent) 55%, transparent)",
  cursor: "crosshair",
  zIndex: 4,
};

export const graphNodeInputHandleStyle = (active: boolean): CSSProperties => ({
  ...graphNodeHandleBaseStyle,
  left: "-8px",
  background: active ? "var(--pw-token-success)" : "var(--pw-token-text-muted)",
  boxShadow: active
    ? "0 0 0 3px color-mix(in srgb, var(--pw-token-success) 24%, transparent)"
    : graphNodeHandleBaseStyle.boxShadow,
});

export const graphNodeOutputHandleStyle = (active: boolean): CSSProperties => ({
  ...graphNodeHandleBaseStyle,
  right: "-8px",
  background: active ? "var(--pw-token-success)" : "var(--pw-token-accent)",
  boxShadow: active
    ? "0 0 0 3px color-mix(in srgb, var(--pw-token-success) 24%, transparent)"
    : graphNodeHandleBaseStyle.boxShadow,
});

export const graphEdgeRemoveButtonStyle: CSSProperties = {
  position: "absolute",
  // The canvas content tree sets pointerEvents:none; without this override the
  // button inherits it and clicks pass through to the edge hit-path underneath.
  pointerEvents: "auto",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "22px",
  height: "22px",
  padding: 0,
  border: "1px solid color-mix(in srgb, var(--pw-token-danger) 48%, var(--pw-token-border))",
  borderRadius: "999px",
  background: "var(--pw-token-surface-25d-bg)",
  color: "var(--pw-token-danger)",
  fontSize: "16px",
  fontWeight: 800,
  lineHeight: 1,
  cursor: "pointer",
  zIndex: 6,
  boxShadow: "0 6px 18px rgb(var(--pw-token-sheet-shadow-rgb) / 0.35)",
};

export const graphDiagnosticRowStyle: CSSProperties = {
  display: "grid",
  gap: "5px",
  padding: "8px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "8px",
  background: "var(--pw-token-bg-surface)",
};

export const graphPaletteItems: Array<{ kind: WorkflowGraphPaletteNodeKind; label: string; description: string }> = [
  { kind: "agent", label: "Agent", description: "Paperwork assignee step" },
  { kind: "tool", label: "Tool", description: "System tool execution" },
  { kind: "if", label: "IF", description: "Route by typed conditions" },
  { kind: "complete", label: "Complete", description: "Finish the workflow successfully" },
  { kind: "branch", label: "Branch", description: "Conditional flow container" },
  { kind: "loop", label: "Loop", description: "For-each container" },
  { kind: "approval", label: "Approval", description: "Suspend until approved" },
  { kind: "failure-handler", label: "Failure", description: "Failure edge handler" },
];
