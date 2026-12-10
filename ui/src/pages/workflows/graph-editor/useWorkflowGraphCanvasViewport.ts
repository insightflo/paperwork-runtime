import * as React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GraphCanvasPanState } from "./graphUiUtils.js";
import { NODE_MIN_HEIGHT, NODE_WIDTH } from "./graphEdgeGeometry.js";
import { clampGraphCanvasScale, clampGraphInspectorWidth } from "./WorkflowGraphEditorHelpers.js";

export type GraphCanvasBounds = { minX: number; minY: number; maxX: number; maxY: number };

const DEFAULT_VIEWPORT = { width: 800, height: 520 };
const FIT_MIN_SCALE = 0.45;
const FIT_MAX_SCALE = 1.25;
const LOOPBACK_X_MARGIN = 24;
const LOOPBACK_FIT_CLEARANCE = 48;
const LOOPBACK_MIN_Y = 12;

export function computeFitCanvasViewport(
  bounds: GraphCanvasBounds,
  viewport: { width: number; height: number },
  padding = 48,
): { scale: number; panX: number; panY: number } {
  const safePad = Number.isFinite(padding) && padding >= 0 ? padding : 48;
  const viewW = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : DEFAULT_VIEWPORT.width;
  const viewH = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : DEFAULT_VIEWPORT.height;
  const minX = Math.min(bounds.minX, bounds.maxX);
  const maxX = Math.max(bounds.minX, bounds.maxX);
  const minY = Math.min(bounds.minY, bounds.maxY);
  const maxY = Math.max(bounds.minY, bounds.maxY);
  const availW = Math.max(1, viewW - safePad * 2);
  const availH = Math.max(1, viewH - safePad * 2);
  const rawScale = Math.min(availW / Math.max(1, maxX - minX), availH / Math.max(1, maxY - minY));
  const scale = Math.min(FIT_MAX_SCALE, Math.max(FIT_MIN_SCALE, rawScale));
  return {
    scale,
    panX: viewW / 2 - ((minX + maxX) / 2) * scale,
    panY: viewH / 2 - ((minY + maxY) / 2) * scale,
  };
}

export function computeGraphNodesBounds(
  nodes: ReadonlyArray<{ id: string; x: number; y: number }>,
  edges: ReadonlyArray<{ source: string; target: string; kind?: string }>,
  container?: HTMLElement | null,
): GraphCanvasBounds | null {
  if (nodes.length === 0) return null;
  const heights = new Map<string, number>();
  for (const el of container?.querySelectorAll<HTMLElement>("[data-graph-node-id]") ?? []) {
    const id = el.dataset.graphNodeId;
    if (id && el.offsetHeight > 0) heights.set(id, el.offsetHeight);
  }
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const hasLoopback = edges.some((edge) => {
    if (edge.kind === "early-stop") return true;
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    return Boolean(source && target && target.x <= source.x + LOOPBACK_X_MARGIN);
  });
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const node of nodes) {
    const h = heights.get(node.id);
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + NODE_WIDTH);
    maxY = Math.max(maxY, node.y + (h && h > 0 ? h : NODE_MIN_HEIGHT));
  }
  if (hasLoopback) minY = Math.min(minY, Math.max(LOOPBACK_MIN_Y, minY - LOOPBACK_FIT_CLEARANCE));
  return { minX, minY, maxX, maxY };
}

export function useWorkflowGraphCanvasViewport({
  closeGraphContextMenu,
}: {
  closeGraphContextMenu: () => void;
}) {
  const [canvasScale, setCanvasScale] = useState<number>(1);
  const [graphInspectorWidth, setGraphInspectorWidth] = useState<number>(420);
  const [isCanvasPanning, setIsCanvasPanning] = useState<boolean>(false);
  const [canvasPanX, setCanvasPanX] = useState<number>(0);
  const [canvasPanY, setCanvasPanY] = useState<number>(0);
  const graphCanvasRef = useRef<HTMLDivElement | null>(null);
  const graphCanvasPanRef = useRef<GraphCanvasPanState | null>(null);

  const setCanvasScaleFromPoint = useCallback((nextScale: number, clientX?: number, clientY?: number): void => {
    const container = graphCanvasRef.current;
    const normalizedScale = clampGraphCanvasScale(nextScale);
    if (!container || clientX === undefined || clientY === undefined) {
      setCanvasScale(normalizedScale);
      return;
    }
    const rect = container.getBoundingClientRect();
    const offsetX = clientX - rect.left + container.scrollLeft;
    const offsetY = clientY - rect.top + container.scrollTop;
    const graphX = (-canvasPanX + offsetX) / canvasScale;
    const graphY = (-canvasPanY + offsetY) / canvasScale;
    setCanvasScale(normalizedScale);
    setCanvasPanX(offsetX - graphX * normalizedScale);
    setCanvasPanY(offsetY - graphY * normalizedScale);
  }, [canvasPanX, canvasPanY, canvasScale]);

  useEffect(() => {
    const container = graphCanvasRef.current;
    if (!container) return undefined;
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault();
      closeGraphContextMenu();
      setCanvasScaleFromPoint(canvasScale + (event.deltaY > 0 ? -0.1 : 0.1), event.clientX, event.clientY);
    };
    container.addEventListener("wheel", handleWheel, { passive: false });
    return () => container.removeEventListener("wheel", handleWheel);
  }, [canvasScale, closeGraphContextMenu, setCanvasScaleFromPoint]);

  const centerCanvasOnGraphPoint = useCallback((graphX: number, graphY: number): void => {
    const container = graphCanvasRef.current;
    if (!container) return;
    setCanvasPanX(container.scrollLeft + container.clientWidth / 2 - graphX * canvasScale);
    setCanvasPanY(container.scrollTop + container.clientHeight / 2 - graphY * canvasScale);
  }, [canvasScale]);

  const fitCanvasToBounds = useCallback((bounds: GraphCanvasBounds): void => {
    const container = graphCanvasRef.current;
    const width = container && container.clientWidth > 0 ? container.clientWidth : DEFAULT_VIEWPORT.width;
    const height = container && container.clientHeight > 0 ? container.clientHeight : DEFAULT_VIEWPORT.height;
    const { scale, panX, panY } = computeFitCanvasViewport(bounds, { width, height });
    setCanvasScale(scale);
    setCanvasPanX((container?.scrollLeft ?? 0) + panX);
    setCanvasPanY((container?.scrollTop ?? 0) + panY);
  }, []);

  const beginCanvasPan = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-graph-node='true'], [data-graph-toolbar='true'], [data-graph-menu='true'], [data-graph-edge='true'], [data-graph-handle='true'], [data-graph-edge-remove='true']")) return;
    if (event.button !== 0 && event.button !== 1) return;
    closeGraphContextMenu();
    graphCanvasPanRef.current = {
      pointerId: event.pointerId, startClientX: event.clientX, startClientY: event.clientY,
      startPanX: canvasPanX, startPanY: canvasPanY,
    };
    setIsCanvasPanning(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }, [canvasPanX, canvasPanY, closeGraphContextMenu]);

  const handleCanvasPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const pan = graphCanvasPanRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    setCanvasPanX(pan.startPanX + (event.clientX - pan.startClientX));
    setCanvasPanY(pan.startPanY + (event.clientY - pan.startClientY));
  }, []);

  const endCanvasPan = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const pan = graphCanvasPanRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    graphCanvasPanRef.current = null;
    setIsCanvasPanning(false);
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* already released */ }
  }, []);

  const beginGraphInspectorResize = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startClientX = event.clientX;
    const startWidth = graphInspectorWidth;
    const onMove = (moveEvent: PointerEvent): void => {
      setGraphInspectorWidth(clampGraphInspectorWidth(startWidth - (moveEvent.clientX - startClientX)));
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [graphInspectorWidth]);

  return {
    canvasScale, canvasPanX, canvasPanY, graphInspectorWidth, graphCanvasRef, isCanvasPanning,
    setCanvasScaleFromPoint, centerCanvasOnGraphPoint, fitCanvasToBounds,
    beginCanvasPan, handleCanvasPointerMove, endCanvasPan, beginGraphInspectorResize,
  };
}
