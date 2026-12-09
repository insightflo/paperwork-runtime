import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

export type VirtualScrollAlign = "start" | "center" | "end" | "nearest";

export interface VirtualWindowRange {
  startIndex: number; endIndex: number; topSpacerPx: number; bottomSpacerPx: number; totalHeightPx: number;
}

export interface VirtualWindowResult extends VirtualWindowRange {
  scrollToIndex: (index: number, align?: VirtualScrollAlign) => void;
}

export interface UseVirtualWindowOptions {
  count: number; estimateSize: number; overscan?: number; enabled?: boolean;
  scrollContainerRef?: RefObject<HTMLElement | null>; findScrollParent?: boolean; fallbackViewportHeight?: number;
}

export function computeVirtualWindow(params: {
  count: number; estimateSize: number; scrollTop: number; viewportHeight: number; overscan?: number; enabled?: boolean;
}): VirtualWindowRange {
  const count = Math.max(0, Math.floor(params.count));
  const itemSize = Math.max(1, params.estimateSize);
  const totalHeightPx = count * itemSize;
  if (count === 0) return { startIndex: 0, endIndex: -1, topSpacerPx: 0, bottomSpacerPx: 0, totalHeightPx: 0 };
  if (params.enabled === false) {
    return { startIndex: 0, endIndex: count - 1, topSpacerPx: 0, bottomSpacerPx: 0, totalHeightPx };
  }
  const overscan = Math.max(0, Math.floor(params.overscan ?? 6));
  const viewport = Math.max(itemSize, params.viewportHeight);
  const scrollTop = Math.min(Math.max(0, totalHeightPx - viewport), Math.max(0, params.scrollTop));
  const startIndex = Math.max(0, Math.floor(scrollTop / itemSize) - overscan);
  const endIndex = Math.min(count - 1, Math.ceil((scrollTop + viewport) / itemSize) - 1 + overscan);
  return {
    startIndex,
    endIndex,
    topSpacerPx: startIndex * itemSize,
    bottomSpacerPx: Math.max(0, (count - 1 - endIndex) * itemSize),
    totalHeightPx,
  };
}

function isScrollableNode(node: HTMLElement): boolean {
  const oy = typeof window !== "undefined" ? window.getComputedStyle(node).overflowY : "";
  if (oy === "auto" || oy === "scroll" || oy === "overlay") return true;
  return typeof node.className === "string" && /(^|\s)overflow-(?:y-)?(?:auto|scroll)(\s|$)/.test(node.className);
}

function resolveScrollTarget(el: HTMLElement | null, findScrollParent: boolean): HTMLElement | Window | null {
  if (typeof window === "undefined") return null;
  if (!el) return window;
  if (!findScrollParent) return el;
  for (let p = el.parentElement; p; p = p.parentElement) if (isScrollableNode(p)) return p;
  return isScrollableNode(el) ? el : window;
}

function getRelativeOffset(anchor: HTMLElement | null, target: HTMLElement | Window | null): number {
  if (!anchor || !target || target === anchor || typeof window === "undefined") return 0;
  const anchorTop = anchor.getBoundingClientRect().top;
  if (target === window) return Math.max(0, anchorTop + window.scrollY);
  const el = target as HTMLElement;
  return Math.max(0, anchorTop - el.getBoundingClientRect().top + el.scrollTop);
}

export function useVirtualWindow({
  count, estimateSize, overscan = 6, enabled = true,
  scrollContainerRef, findScrollParent = false, fallbackViewportHeight = 600,
}: UseVirtualWindowOptions): VirtualWindowResult {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(fallbackViewportHeight);
  const metricsRef = useRef({ scrollTop: 0, viewportHeight: fallbackViewportHeight });
  const targetRef = useRef<HTMLElement | Window | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const anchor = scrollContainerRef?.current ?? null;
    const target = resolveScrollTarget(anchor, findScrollParent);
    targetRef.current = target;
    if (!target) return;

    const readMetrics = () => {
      const rawTop = target === window ? window.scrollY : (target as HTMLElement).scrollTop;
      const nextTop = Math.max(0, rawTop - getRelativeOffset(anchor, target));
      const rawH = target === window ? window.innerHeight : (target as HTMLElement).clientHeight;
      const nextH = rawH > 0 ? rawH : fallbackViewportHeight;
      metricsRef.current = { scrollTop: nextTop, viewportHeight: nextH };
      setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
      setViewportHeight((prev) => (prev === nextH ? prev : nextH));
    };

    readMetrics();
    target.addEventListener("scroll", readMetrics, { passive: true });
    window.addEventListener("resize", readMetrics);
    const observer = target !== window && typeof ResizeObserver !== "undefined" ? new ResizeObserver(readMetrics) : null;
    observer?.observe(target as HTMLElement);
    return () => {
      target.removeEventListener("scroll", readMetrics);
      window.removeEventListener("resize", readMetrics);
      observer?.disconnect();
    };
  }, [enabled, findScrollParent, scrollContainerRef, fallbackViewportHeight]);

  const scrollToIndex = useCallback((index: number, align: VirtualScrollAlign = "start") => {
    if (count <= 0) return;
    const itemSize = Math.max(1, estimateSize);
    const itemTop = Math.min(count - 1, Math.max(0, Math.floor(index))) * itemSize;
    const itemBottom = itemTop + itemSize;
    const { scrollTop: currentTop, viewportHeight: rawVp } = metricsRef.current;
    const viewport = Math.max(itemSize, rawVp);
    let nextTop = currentTop;
    if (align === "start") nextTop = itemTop;
    else if (align === "end") nextTop = itemBottom - viewport;
    else if (align === "center") nextTop = itemTop - (viewport - itemSize) / 2;
    else if (itemTop < currentTop) nextTop = itemTop;
    else if (itemBottom > currentTop + viewport) nextTop = itemBottom - viewport;

    nextTop = Math.min(Math.max(0, count * itemSize - viewport), Math.max(0, Math.round(nextTop)));
    metricsRef.current.scrollTop = nextTop;
    setScrollTop(nextTop);

    const anchor = scrollContainerRef?.current ?? null;
    const target = targetRef.current ?? resolveScrollTarget(anchor, findScrollParent);
    if (!target || typeof window === "undefined") return;
    const targetTop = getRelativeOffset(anchor, target) + nextTop;
    if (target === window) window.scrollTo?.(0, targetTop);
    else (target as HTMLElement).scrollTop = targetTop;
  }, [count, estimateSize, findScrollParent, scrollContainerRef]);

  const range = useMemo(
    () => computeVirtualWindow({ count, estimateSize, scrollTop, viewportHeight, overscan, enabled }),
    [count, estimateSize, scrollTop, viewportHeight, overscan, enabled],
  );
  return { ...range, scrollToIndex };
}
