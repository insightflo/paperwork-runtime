// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useGraphEditorShortcuts, type UseGraphEditorShortcutsOptions } from "./useGraphEditorShortcuts.js";
import { computeFitCanvasViewport } from "./useWorkflowGraphCanvasViewport.js";
import { snapGraphCoordinate } from "./useGraphNodeDrag.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;

function Harness({ options }: { options: UseGraphEditorShortcutsOptions }) {
  useGraphEditorShortcuts(options);
  return (
    <div>
      <input data-testid="input" />
      <textarea data-testid="textarea" />
      <select data-testid="select"><option value="a">A</option></select>
    </div>
  );
}

function makeOptions(overrides: Partial<UseGraphEditorShortcutsOptions> = {}) {
  return {
    detailsOpen: false,
    pendingConnection: null,
    onDeleteSelected: vi.fn(),
    onCancelPendingConnection: vi.fn(),
    onFitCanvas: vi.fn(),
    onResetZoom: vi.fn(),
    onCenterSelected: vi.fn(),
    onToggleGridSnap: vi.fn(),
    onToggleEdgeRouteStyle: vi.fn(),
    ...overrides,
  };
}

async function mountShortcuts(overrides: Partial<UseGraphEditorShortcutsOptions> = {}) {
  const options = makeOptions(overrides);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<Harness options={options} />));
  return options;
}

function fireKey(target: EventTarget, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
});

describe("useGraphEditorShortcuts", () => {
  it("invokes onDeleteSelected for Delete and Backspace when detailsOpen is false", async () => {
    const opts = await mountShortcuts();
    const delEvt = fireKey(window, "Delete");
    const bsEvt = fireKey(window, "Backspace");
    expect(opts.onDeleteSelected).toHaveBeenCalledTimes(2);
    expect(delEvt.defaultPrevented).toBe(true);
    expect(bsEvt.defaultPrevented).toBe(true);
  });

  it("bypasses all shortcuts when detailsOpen is true", async () => {
    const opts = await mountShortcuts({
      detailsOpen: true,
      pendingConnection: { sourceStepId: "a", when: "success" },
    });
    for (const key of ["Delete", "Backspace", "Escape", "F", "1", "C", "G", "E"]) {
      const evt = fireKey(window, key);
      expect(evt.defaultPrevented).toBe(false);
    }
    expect(opts.onDeleteSelected).not.toHaveBeenCalled();
    expect(opts.onCancelPendingConnection).not.toHaveBeenCalled();
    expect(opts.onFitCanvas).not.toHaveBeenCalled();
    expect(opts.onResetZoom).not.toHaveBeenCalled();
    expect(opts.onCenterSelected).not.toHaveBeenCalled();
    expect(opts.onToggleGridSnap).not.toHaveBeenCalled();
    expect(opts.onToggleEdgeRouteStyle).not.toHaveBeenCalled();
  });

  it("never intercepts modifier key combos (Cmd+C, Ctrl+F, Alt+E, Cmd+1)", async () => {
    const opts = await mountShortcuts();
    const combos: Array<[string, KeyboardEventInit]> = [
      ["c", { metaKey: true }],
      ["f", { ctrlKey: true }],
      ["e", { altKey: true }],
      ["1", { metaKey: true }],
    ];
    for (const [key, init] of combos) {
      const evt = fireKey(window, key, init);
      expect(evt.defaultPrevented).toBe(false);
    }
    expect(opts.onCenterSelected).not.toHaveBeenCalled();
    expect(opts.onFitCanvas).not.toHaveBeenCalled();
    expect(opts.onToggleEdgeRouteStyle).not.toHaveBeenCalled();
    expect(opts.onResetZoom).not.toHaveBeenCalled();
  });

  it("ignores editable targets (input, textarea, select)", async () => {
    const opts = await mountShortcuts();
    for (const selector of ["input", "textarea", "select"]) {
      const el = container.querySelector(selector)!;
      for (const key of ["Delete", "Backspace", "f", "1", "c", "g", "e"]) {
        fireKey(el, key);
      }
    }
    expect(opts.onDeleteSelected).not.toHaveBeenCalled();
    expect(opts.onFitCanvas).not.toHaveBeenCalled();
    expect(opts.onResetZoom).not.toHaveBeenCalled();
    expect(opts.onCenterSelected).not.toHaveBeenCalled();
    expect(opts.onToggleGridSnap).not.toHaveBeenCalled();
    expect(opts.onToggleEdgeRouteStyle).not.toHaveBeenCalled();
  });

  it("cancels pendingConnection on Escape without preventing default", async () => {
    const opts = await mountShortcuts({
      pendingConnection: { sourceStepId: "step-1", when: "success" },
    });
    const evt = fireKey(window, "Escape");
    expect(opts.onCancelPendingConnection).toHaveBeenCalledTimes(1);
    expect(evt.defaultPrevented).toBe(false);
  });

  it("invokes F, 1, C, G, and E handlers cleanly", async () => {
    const opts = await mountShortcuts();
    fireKey(window, "f");
    fireKey(window, "1");
    fireKey(window, "C");
    fireKey(window, "g");
    fireKey(window, "E");
    expect(opts.onFitCanvas).toHaveBeenCalledTimes(1);
    expect(opts.onResetZoom).toHaveBeenCalledTimes(1);
    expect(opts.onCenterSelected).toHaveBeenCalledTimes(1);
    expect(opts.onToggleGridSnap).toHaveBeenCalledTimes(1);
    expect(opts.onToggleEdgeRouteStyle).toHaveBeenCalledTimes(1);
  });
});

describe("computeFitCanvasViewport & snapGraphCoordinate", () => {
  it("centers bounds inside the viewport and clamps scale within [0.45, 1.25]", () => {
    const fitted = computeFitCanvasViewport(
      { minX: 100, minY: 50, maxX: 900, maxY: 450 },
      { width: 896, height: 496 },
      48,
    );
    expect(fitted.scale).toBeCloseTo(1, 5);
    expect(fitted.panX).toBeCloseTo(896 / 2 - 500, 5);
    expect(fitted.panY).toBeCloseTo(496 / 2 - 250, 5);

    const huge = computeFitCanvasViewport(
      { minX: 0, minY: 0, maxX: 5000, maxY: 4000 },
      { width: 800, height: 600 },
    );
    expect(huge.scale).toBe(0.45);

    const tiny = computeFitCanvasViewport(
      { minX: 20, minY: 20, maxX: 20, maxY: 20 },
      { width: 800, height: 600 },
    );
    expect(tiny.scale).toBe(1.25);
    expect(tiny.panX).toBeCloseTo(400 - 20 * 1.25, 5);
    expect(tiny.panY).toBeCloseTo(300 - 20 * 1.25, 5);
  });

  it("snaps coordinates to 16px grid when enabled and rounds raw values when disabled", () => {
    expect(snapGraphCoordinate(23, true)).toBe(16);
    expect(snapGraphCoordinate(25, true)).toBe(32);
    expect(snapGraphCoordinate(23.4, false)).toBe(23);
    expect(Object.is(snapGraphCoordinate(-0.2, true), 0)).toBe(true);
  });
});
