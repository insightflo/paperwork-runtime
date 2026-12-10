import * as React from "react";
import { useRef, useState } from "react";
import type { GraphNodeDragState } from "./graphUiUtils.js";

export const GRAPH_GRID_SIZE = 16;

type InternalNodeDragState = GraphNodeDragState & {
  lastX: number;
  lastY: number;
};

export function snapGraphCoordinate(value: number, snapToGrid: boolean): number {
  const snapped = snapToGrid
    ? Math.round(value / GRAPH_GRID_SIZE) * GRAPH_GRID_SIZE
    : Math.round(value);
  return Object.is(snapped, -0) ? 0 : snapped;
}

export type UseGraphNodeDragOptions = {
  canvasScale: number;
  snapToGrid: boolean;
  onSelectStep: (stepId: string) => void;
  onMoveNode: (stepId: string, x: number, y: number) => void;
  onCloseContextMenu: () => void;
};

export function useGraphNodeDrag({
  canvasScale,
  snapToGrid,
  onSelectStep,
  onMoveNode,
  onCloseContextMenu,
}: UseGraphNodeDragOptions) {
  const [draggingStepId, setDraggingStepId] = useState<string | null>(null);
  const dragRef = useRef<InternalNodeDragState | null>(null);
  const suppressNodeClickRef = useRef<string | null>(null);

  function beginNodeDrag(
    event: React.PointerEvent<HTMLButtonElement>,
    stepId: string,
    x: number,
    y: number,
  ): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    onCloseContextMenu();
    onSelectStep(stepId);
    dragRef.current = {
      stepId,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: x,
      startY: y,
      lastX: Math.round(x),
      lastY: Math.round(y),
      moved: false,
    };
    setDraggingStepId(stepId);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleNodePointerMove(event: React.PointerEvent<HTMLButtonElement>): void {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const scale = canvasScale > 0 ? canvasScale : 1;
    const deltaX = (event.clientX - drag.startClientX) / scale;
    const deltaY = (event.clientY - drag.startClientY) / scale;
    if (Math.abs(deltaX) > 2 || Math.abs(deltaY) > 2) drag.moved = true;
    if (!drag.moved) return;
    const shouldSnap = snapToGrid && !event.altKey;
    const nextX = snapGraphCoordinate(drag.startX + deltaX, shouldSnap);
    const nextY = snapGraphCoordinate(drag.startY + deltaY, shouldSnap);
    if (nextX === drag.lastX && nextY === drag.lastY) return;
    drag.lastX = nextX;
    drag.lastY = nextY;
    onMoveNode(drag.stepId, nextX, nextY);
  }

  function endNodeDrag(event: React.PointerEvent<HTMLButtonElement>): void {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.moved) suppressNodeClickRef.current = drag.stepId;
    dragRef.current = null;
    setDraggingStepId(null);
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture may already be released by the browser.
    }
  }

  function handleNodeClick(event: React.MouseEvent<HTMLButtonElement>, stepId: string): void {
    if (suppressNodeClickRef.current === stepId) {
      suppressNodeClickRef.current = null;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.stopPropagation();
    onSelectStep(stepId);
  }

  return {
    draggingStepId,
    beginNodeDrag,
    handleNodePointerMove,
    endNodeDrag,
    handleNodeClick,
  };
}
