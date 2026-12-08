// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueHeaderActions } from "../components/IssueHeaderActions";
import { MISSION_DETAIL_TABS, resolveMissionDetailTab } from "../pages/MissionDetail";

const writeText = vi.fn<(value: string) => Promise<void>>();

let host: HTMLDivElement;
let root: Root;

function baseProps(overrides: Partial<Parameters<typeof IssueHeaderActions>[0]> = {}) {
  return {
    displayId: "ISS-42",
    title: "Fix mobile overflow &amp; copy",
    description: "Detailed body",
    canWrite: true,
    writeRequiredTitle: "Member, admin, or owner role required to edit work items",
    panelVisible: false,
    onCreateSubItem: vi.fn(),
    onOpenMobileProps: vi.fn(),
    onShowPanel: vi.fn(),
    onHideIssue: vi.fn(),
    onNotify: vi.fn(),
    ...overrides,
  };
}

function findMenuButton(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === label,
  );
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("IssueHeaderActions", () => {
  it("renders click-to-copy ID and mobile-visible overflow trigger without hidden md:inline-flex", async () => {
    const props = baseProps();
    await act(async () => {
      root.render(<IssueHeaderActions {...props} />);
    });

    const idBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy ID ISS-42"]');
    expect(idBtn).toBeTruthy();
    expect(idBtn?.type).toBe("button");

    const overflowBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More work item actions"]');
    expect(overflowBtn).toBeTruthy();
    expect(overflowBtn?.className).not.toContain("hidden");
    expect(overflowBtn?.className).not.toContain("md:inline-flex");

    await act(async () => {
      idBtn!.click();
    });
    expect(writeText).toHaveBeenCalledWith("ISS-42");
    expect(idBtn?.querySelector('[role="status"]')?.textContent).toContain("Copied");
    expect(props.onNotify).toHaveBeenCalledWith("Copied ISS-42");
  });

  it("copies ID, Link, and Markdown from the overflow menu cleanly", async () => {
    const props = baseProps();
    await act(async () => {
      root.render(<IssueHeaderActions {...props} />);
    });

    const openMenu = async () => {
      const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="More work item actions"]')!;
      await act(async () => {
        trigger.click();
      });
    };

    await openMenu();
    await act(async () => {
      findMenuButton("Copy ID")!.click();
    });
    expect(writeText).toHaveBeenLastCalledWith("ISS-42");
    expect(props.onNotify).toHaveBeenLastCalledWith("Copied ISS-42");

    await openMenu();
    await act(async () => {
      findMenuButton("Copy Link")!.click();
    });
    expect(writeText).toHaveBeenLastCalledWith(window.location.href);
    expect(props.onNotify).toHaveBeenLastCalledWith("Copied link");

    await openMenu();
    await act(async () => {
      findMenuButton("Copy Markdown")!.click();
    });
    expect(writeText).toHaveBeenLastCalledWith("[ISS-42] Fix mobile overflow & copy");
    expect(props.onNotify).toHaveBeenLastCalledWith("Copied markdown");
  });

  it("enforces RBAC canWrite guard on Sub-item and Hide this Work Item", async () => {
    const props = baseProps({ canWrite: false });
    await act(async () => {
      root.render(<IssueHeaderActions {...props} />);
    });

    const subItemBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Sub-item"]')!;
    expect(subItemBtn.disabled).toBe(true);

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="More work item actions"]')!;
    await act(async () => {
      trigger.click();
    });
    const hideBtn = findMenuButton("Hide this Work Item")!;
    expect(hideBtn.disabled).toBe(true);
    expect(hideBtn.title).toBe(props.writeRequiredTitle);
  });
});

describe("MissionDetail ?tab= URL normalization", () => {
  it("preserves every allowed mission tab value", () => {
    for (const tab of MISSION_DETAIL_TABS) {
      expect(resolveMissionDetailTab(tab)).toBe(tab);
    }
  });

  it("falls back to overview on invalid, empty, or missing tab values", () => {
    expect(resolveMissionDetailTab(null)).toBe("overview");
    expect(resolveMissionDetailTab(undefined)).toBe("overview");
    expect(resolveMissionDetailTab("")).toBe("overview");
    expect(resolveMissionDetailTab("execution")).toBe("overview");
    expect(resolveMissionDetailTab("invalid-tab")).toBe("overview");
    expect(resolveMissionDetailTab("WORKFLOW")).toBe("overview");
  });
});
