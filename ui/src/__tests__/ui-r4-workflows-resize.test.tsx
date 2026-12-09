// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT,
  WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY,
  WORKFLOW_DEFINITIONS_LARGE_STEP_PX,
  WORKFLOW_DEFINITIONS_MAX_HEIGHT,
  WORKFLOW_DEFINITIONS_MIN_HEIGHT,
  WORKFLOW_DEFINITIONS_STEP_PX,
  WorkflowDefinitionsResizeHandle,
  readWorkflowDefinitionsHeight,
  writeWorkflowDefinitionsHeight,
} from "../pages/workflows/workflow-definitions-resize-handle";
import { Workflows } from "../pages/Workflows";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const STABLE_OVERVIEW = vi.hoisted(() => ({
  data: { workflows: [], activeRuns: [], recentRuns: [], projects: [], labels: [] },
}));

vi.mock("../pages/workflows/workflow-page-api.js", () => ({
  fetchCompanyLabels: vi.fn(async () => []),
  useHostContext: () => ({ companyId: "company-1" }),
  useWorkflowOverview: () => ({ loading: false, data: STABLE_OVERVIEW.data, error: null, refresh: vi.fn(async () => {}) }),
  useAvailableWorkflowTools: () => ({ tools: [], grants: [], toolSystem: { available: false } }),
  usePluginAction: () => vi.fn(async () => ({})),
}));
vi.mock("../pages/workflows/workflow-definitions-table.js", () => ({ DefinitionsTable: () => null }));
vi.mock("../pages/workflows/workflow-run-sections.js", () => ({ WorkflowRunSections: () => null }));
vi.mock("../pages/workflows/workflow-create-form.js", () => ({ WorkflowCreateForm: () => null }));
vi.mock("../pages/workflows/workflow-help-overlay.js", () => ({ WorkflowHelpOverlay: () => null }));
vi.mock("../components/workflows/WorkflowsHarnessHeaderStrip.js", () => ({ WorkflowsHarnessHeaderStrip: () => null }));

let host: HTMLDivElement;
let root: Root;

function pressKey(target: Element, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
}

function StatefulHandleHarness({ initialHeight = null }: { initialHeight?: number | null }) {
  const [height, setHeight] = useState<number | null>(initialHeight);
  return (
    <WorkflowDefinitionsResizeHandle
      collapsed={false}
      height={height}
      onHeightChange={(next) => setHeight(writeWorkflowDefinitionsHeight(next))}
    />
  );
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.style.cursor = "";
  vi.restoreAllMocks();
});

describe("UI R4-09 workflow definitions split-panel storage helpers", () => {
  it("persists, clamps, clears, and safely handles invalid or throwing storage", () => {
    expect(readWorkflowDefinitionsHeight()).toBeNull();

    localStorage.setItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY, "not-a-number");
    expect(readWorkflowDefinitionsHeight()).toBeNull();

    expect(writeWorkflowDefinitionsHeight(512.4)).toBe(512);
    expect(localStorage.getItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY)).toBe("512");
    expect(readWorkflowDefinitionsHeight()).toBe(512);

    expect(writeWorkflowDefinitionsHeight(40)).toBe(WORKFLOW_DEFINITIONS_MIN_HEIGHT);
    expect(readWorkflowDefinitionsHeight()).toBe(WORKFLOW_DEFINITIONS_MIN_HEIGHT);

    localStorage.setItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY, "9999");
    expect(readWorkflowDefinitionsHeight()).toBe(WORKFLOW_DEFINITIONS_MAX_HEIGHT);

    expect(writeWorkflowDefinitionsHeight(null)).toBeNull();
    expect(localStorage.getItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY)).toBeNull();

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readWorkflowDefinitionsHeight()).toBeNull();
  });
});

describe("UI R4-09 WorkflowDefinitionsResizeHandle accessibility and controls", () => {
  it("hides when collapsed and renders separator ARIA attributes and focus-visible styling", async () => {
    await act(async () => {
      root.render(<WorkflowDefinitionsResizeHandle collapsed height={300} onHeightChange={() => {}} />);
    });
    expect(host.querySelector("#wf-resize-handle")).toBeNull();

    await act(async () => {
      root.render(<StatefulHandleHarness />);
    });
    const handle = host.querySelector<HTMLDivElement>('[role="separator"]');
    expect(handle).not.toBeNull();
    expect(handle!.getAttribute("aria-orientation")).toBe("horizontal");
    expect(handle!.getAttribute("aria-label")).toBe("Resize workflow definitions panel");
    expect(handle!.getAttribute("aria-valuemin")).toBe(String(WORKFLOW_DEFINITIONS_MIN_HEIGHT));
    expect(handle!.getAttribute("aria-valuemax")).toBe(String(WORKFLOW_DEFINITIONS_MAX_HEIGHT));
    expect(handle!.getAttribute("aria-valuenow")).toBe(String(WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT));
    expect(handle!.tabIndex).toBe(0);
    expect(handle!.className).toContain("focus-visible:ring-2");
    expect(handle!.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });

  it("resizes via Arrow, Shift+Arrow, Home, End, double-click reset, and mouse drag", async () => {
    await act(async () => {
      root.render(<StatefulHandleHarness initialHeight={420} />);
    });
    const handle = host.querySelector<HTMLDivElement>('[role="separator"]')!;

    await act(async () => pressKey(handle, "ArrowDown"));
    expect(handle.getAttribute("aria-valuenow")).toBe(String(420 + WORKFLOW_DEFINITIONS_STEP_PX));

    await act(async () => pressKey(handle, "ArrowUp"));
    expect(handle.getAttribute("aria-valuenow")).toBe("420");

    await act(async () => pressKey(handle, "ArrowDown", { shiftKey: true }));
    expect(handle.getAttribute("aria-valuenow")).toBe(String(420 + WORKFLOW_DEFINITIONS_LARGE_STEP_PX));

    await act(async () => pressKey(handle, "ArrowUp", { shiftKey: true }));
    expect(handle.getAttribute("aria-valuenow")).toBe("420");

    await act(async () => pressKey(handle, "Home"));
    expect(handle.getAttribute("aria-valuenow")).toBe(String(WORKFLOW_DEFINITIONS_MIN_HEIGHT));
    await act(async () => pressKey(handle, "ArrowUp"));
    expect(handle.getAttribute("aria-valuenow")).toBe(String(WORKFLOW_DEFINITIONS_MIN_HEIGHT));

    await act(async () => pressKey(handle, "End"));
    expect(handle.getAttribute("aria-valuenow")).toBe(String(WORKFLOW_DEFINITIONS_MAX_HEIGHT));
    await act(async () => pressKey(handle, "ArrowDown"));
    expect(handle.getAttribute("aria-valuenow")).toBe(String(WORKFLOW_DEFINITIONS_MAX_HEIGHT));

    await act(async () => {
      handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(handle.getAttribute("aria-valuenow")).toBe(String(WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT));
    expect(localStorage.getItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY)).toBe(String(WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT));

    await act(async () => {
      handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 100 }));
      window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientY: 180 }));
    });
    expect(handle.getAttribute("aria-valuenow")).toBe("500");
    expect(document.body.style.cursor).toBe("ns-resize");

    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(document.body.style.cursor).toBe("");
  });

  it("restores and persists definitions panel height inside Workflows page", async () => {
    localStorage.setItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY, "540");
    await act(async () => {
      root.render(<Workflows />);
    });

    const section = host.querySelector<HTMLElement>("#wf-definitions")!;
    const handle = host.querySelector<HTMLDivElement>('#wf-resize-handle[role="separator"]')!;
    expect(section.style.height).toBe("540px");
    expect(handle.getAttribute("aria-valuenow")).toBe("540");

    await act(async () => pressKey(handle, "ArrowDown"));
    expect(section.style.height).toBe("564px");
    expect(handle.getAttribute("aria-valuenow")).toBe("564");
    expect(localStorage.getItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY)).toBe("564");

    await act(async () => {
      handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(section.style.height).toBe("420px");
    expect(localStorage.getItem(WORKFLOW_DEFINITIONS_HEIGHT_STORAGE_KEY)).toBe("420");
  });
});
