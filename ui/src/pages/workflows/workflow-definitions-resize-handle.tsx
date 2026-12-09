import { useEffect, useRef, useState, type JSX, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type MutableRefObject } from "react";
import { readPaperworkStorageItem, removePaperworkStorageItem, writePaperworkStorageItem } from "../../lib/storage-keys";
import { cn } from "../../lib/utils";

export const WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY = "paperwork:workflows:definitions-height";
export const WORKFLOW_DEFINITIONS_MIN_HEIGHT = 200;
export const WORKFLOW_DEFINITIONS_MAX_HEIGHT = 960;
export const WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT = 420;
export const WORKFLOW_DEFINITIONS_STEP_PX = 24;
export const WORKFLOW_DEFINITIONS_LARGE_STEP_PX = 64;

export function clampWorkflowDefinitionsHeight(
  height: number,
  minHeight = WORKFLOW_DEFINITIONS_MIN_HEIGHT,
  maxHeight = WORKFLOW_DEFINITIONS_MAX_HEIGHT,
): number {
  const lower = Math.min(minHeight, maxHeight);
  const upper = Math.max(minHeight, maxHeight);
  if (!Number.isFinite(height)) return Math.min(upper, Math.max(lower, WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT));
  return Math.min(upper, Math.max(lower, Math.round(height)));
}

export function readWorkflowDefinitionsHeight(
  minHeight = WORKFLOW_DEFINITIONS_MIN_HEIGHT,
  maxHeight = WORKFLOW_DEFINITIONS_MAX_HEIGHT,
): number | null {
  const raw = readPaperworkStorageItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY);
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? clampWorkflowDefinitionsHeight(parsed, minHeight, maxHeight) : null;
}

export function writeWorkflowDefinitionsHeight(
  height: number | null,
  minHeight = WORKFLOW_DEFINITIONS_MIN_HEIGHT,
  maxHeight = WORKFLOW_DEFINITIONS_MAX_HEIGHT,
): number | null {
  if (height === null || !Number.isFinite(height)) {
    removePaperworkStorageItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY);
    return null;
  }
  const clamped = clampWorkflowDefinitionsHeight(height, minHeight, maxHeight);
  writePaperworkStorageItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY, String(clamped));
  return clamped;
}

export interface WorkflowDefinitionsResizeHandleProps {
  collapsed: boolean;
  height: number | null;
  minHeight?: number;
  maxHeight?: number;
  defaultHeight?: number;
  resizeRef?: MutableRefObject<number>;
  startYRef?: MutableRefObject<number>;
  onHeightChange: (height: number) => void;
  onReset?: () => void;
}

export function WorkflowDefinitionsResizeHandle({
  collapsed,
  height,
  minHeight = WORKFLOW_DEFINITIONS_MIN_HEIGHT,
  maxHeight = WORKFLOW_DEFINITIONS_MAX_HEIGHT,
  defaultHeight = WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT,
  resizeRef,
  startYRef,
  onHeightChange,
  onReset,
}: WorkflowDefinitionsResizeHandleProps): JSX.Element | null {
  const internalResizeRef = useRef(0);
  const internalStartYRef = useRef(0);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const activeResizeRef = resizeRef ?? internalResizeRef;
  const activeStartYRef = startYRef ?? internalStartYRef;
  useEffect(() => () => cleanupDragRef.current?.(), []);
  if (collapsed) return null;

  const lower = Math.min(minHeight, maxHeight);
  const upper = Math.max(minHeight, maxHeight);
  const defaultValue = clampWorkflowDefinitionsHeight(defaultHeight, lower, upper);
  const currentHeight = clampWorkflowDefinitionsHeight(height ?? defaultValue, lower, upper);

  const handleMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    cleanupDragRef.current?.();
    const prevHeight = (e.currentTarget.previousElementSibling as HTMLElement | null)?.offsetHeight ?? 0;
    activeStartYRef.current = e.clientY;
    activeResizeRef.current = height ?? (prevHeight > 0 ? prevHeight : defaultValue);
    setIsDragging(true);
    const onMove = (ev: MouseEvent) => {
      onHeightChange(clampWorkflowDefinitionsHeight(activeResizeRef.current + (ev.clientY - activeStartYRef.current), lower, upper));
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      document.body.style.cursor = "";
      cleanupDragRef.current = null;
      setIsDragging(false);
    };
    cleanupDragRef.current = cleanup;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    document.body.style.cursor = "ns-resize";
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? WORKFLOW_DEFINITIONS_LARGE_STEP_PX : WORKFLOW_DEFINITIONS_STEP_PX;
    const next = e.key === "ArrowUp" ? currentHeight - step
      : e.key === "ArrowDown" ? currentHeight + step
      : e.key === "Home" ? lower
      : e.key === "End" ? upper : null;
    if (next === null) return;
    e.preventDefault();
    onHeightChange(clampWorkflowDefinitionsHeight(next, lower, upper));
  };

  return (
    <div
      id="wf-resize-handle"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize workflow definitions panel"
      aria-valuemin={lower}
      aria-valuemax={upper}
      aria-valuenow={currentHeight}
      tabIndex={0}
      title="Drag or use Up/Down arrows to resize (Shift for larger steps, Home/End for bounds, double-click to reset)"
      data-dragging={isDragging ? "true" : undefined}
      className={cn(
        "group relative mx-3 -my-0.5 flex h-2.5 cursor-ns-resize select-none items-center justify-center rounded-sm bg-border/80 outline-none transition-colors duration-150 hover:bg-accent/70 focus-visible:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
        isDragging && "bg-primary/25",
      )}
      onMouseDown={handleMouseDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => (onReset ? onReset() : onHeightChange(defaultValue))}
    >
      <span
        aria-hidden="true"
        className={cn("h-0.5 w-10 rounded-full bg-muted-foreground/70 transition-colors duration-150 group-hover:bg-foreground/80 group-focus-visible:bg-foreground", isDragging && "bg-primary")}
      />
    </div>
  );
}
