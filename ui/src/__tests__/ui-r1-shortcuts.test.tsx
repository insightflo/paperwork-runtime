// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GO_TO_CHORD_PATHS, useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { KeyboardShortcutsDialog } from "../components/KeyboardShortcutsDialog";
import { OPEN_SHORTCUTS_EVENT, SidebarFooterBar, useOpenShortcutsEvent } from "../components/LayoutChrome";

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: null, selectedCompany: null }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    value: (query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    }),
    configurable: true,
  });
}

let host: HTMLDivElement;
let root: Root;

interface HarnessProps {
  onNewIssue?: () => void;
  onToggleSidebar?: () => void;
  onTogglePanel?: () => void;
  onNavigateWorkspace?: (index: 1 | 2 | 3 | 4 | 5) => void;
  onNavigatePath?: (path: string) => void;
}

function ShortcutsHarness(props: HarnessProps) {
  const [open, setOpen] = useState(false);
  useOpenShortcutsEvent(() => setOpen(true));
  useKeyboardShortcuts({ ...props, onOpenShortcuts: () => setOpen((prev) => !prev), shortcutsOpen: open });

  return (
    <div>
      <input aria-label="Search input" />
      <div contentEditable="true" data-testid="editable" />
      <SidebarFooterBar
        instanceSettingsTarget="/instance/settings/general"
        theme="dark"
        nextTheme="light"
        onToggleTheme={() => {}}
        onOpenShortcuts={() => setOpen(true)}
      />
      <KeyboardShortcutsDialog open={open} onOpenChange={setOpen} />
    </div>
  );
}

function pressKey(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
}

async function mountHarness(props: HarnessProps = {}) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/missions"]}>
        <ShortcutsHarness {...props} />
      </MemoryRouter>,
    );
  });
}

beforeEach(() => {
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
});

describe("UI R1-01 global keyboard shortcuts, g+x chords, and KeyboardShortcutsDialog", () => {
  it("blocks c, [, ], 1, g+m, and ? while another open modal dialog exists or inside editable inputs", async () => {
    const handlers = {
      onNewIssue: vi.fn(),
      onToggleSidebar: vi.fn(),
      onTogglePanel: vi.fn(),
      onNavigateWorkspace: vi.fn(),
      onNavigatePath: vi.fn(),
    };
    await mountHarness(handlers);

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("data-state", "open");
    document.body.append(modal);

    await act(async () => {
      for (const key of ["c", "[", "]", "1", "g", "m"]) pressKey(document.body, key);
      pressKey(document.body, "?", { shiftKey: true });
    });

    expect(handlers.onNewIssue).not.toHaveBeenCalled();
    expect(handlers.onToggleSidebar).not.toHaveBeenCalled();
    expect(handlers.onTogglePanel).not.toHaveBeenCalled();
    expect(handlers.onNavigateWorkspace).not.toHaveBeenCalled();
    expect(handlers.onNavigatePath).not.toHaveBeenCalled();
    expect(document.body.querySelector("[data-shortcuts-dialog]")).toBeNull();
    modal.remove();

    await act(async () => {
      pressKey(host.querySelector("input")!, "c");
      pressKey(host.querySelector('[data-testid="editable"]')!, "?");
    });
    expect(handlers.onNewIssue).not.toHaveBeenCalled();
    expect(document.body.querySelector("[data-shortcuts-dialog]")).toBeNull();
  });

  it("navigates via g+x chords and resets after timeout or unrelated key", async () => {
    vi.useFakeTimers();
    const onNavigatePath = vi.fn();
    await mountHarness({ onNavigatePath });

    await act(async () => {
      pressKey(document.body, "g");
      pressKey(document.body, "m");
    });
    expect(onNavigatePath).toHaveBeenCalledWith("/missions");

    await act(async () => {
      pressKey(document.body, "g");
      pressKey(document.body, "t");
      pressKey(document.body, "g");
      pressKey(document.body, "s");
    });
    expect(onNavigatePath).toHaveBeenNthCalledWith(2, "/channels");
    expect(onNavigatePath).toHaveBeenNthCalledWith(3, "/company/settings");

    await act(async () => {
      pressKey(document.body, "g");
      pressKey(document.body, "x");
      pressKey(document.body, "m");
    });
    expect(onNavigatePath).toHaveBeenCalledTimes(3);

    await act(async () => {
      pressKey(document.body, "g");
      vi.advanceTimersByTime(1001);
      pressKey(document.body, "m");
    });
    expect(onNavigatePath).toHaveBeenCalledTimes(3);
    expect(Object.values(GO_TO_CHORD_PATHS)).not.toContain("/goals");
  });

  it("opens KeyboardShortcutsDialog on ?, custom event, and footer button without /goals, and toggles closed on ?", async () => {
    const onNewIssue = vi.fn();
    await mountHarness({ onNewIssue });

    await act(async () => pressKey(document.body, "?", { shiftKey: true }));

    const dialog = document.body.querySelector('[role="dialog"][data-shortcuts-dialog="true"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("Keyboard Shortcuts");
    expect(dialog!.textContent).toContain("Global");
    expect(dialog!.textContent).toContain("Navigation (G then key)");
    expect(dialog!.textContent).toContain("Lists & Triage");
    expect(dialog!.textContent).not.toContain("/goals");
    expect(dialog!.textContent).not.toContain("Goals");
    expect(dialog!.querySelectorAll("kbd").length).toBeGreaterThan(10);

    await act(async () => pressKey(document.body, "c"));
    expect(onNewIssue).not.toHaveBeenCalled();

    await act(async () => pressKey(document.body, "?", { shiftKey: true }));
    expect(document.body.querySelector("[data-shortcuts-dialog]")).toBeNull();

    await act(async () => window.dispatchEvent(new CustomEvent(OPEN_SHORTCUTS_EVENT)));
    expect(document.body.querySelector("[data-shortcuts-dialog]")).not.toBeNull();

    await act(async () => pressKey(document.body, "?", { shiftKey: true }));
    expect(document.body.querySelector("[data-shortcuts-dialog]")).toBeNull();

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Keyboard shortcuts"]');
    expect(trigger?.getAttribute("title")).toBe("Keyboard shortcuts (?)");
    await act(async () => trigger!.click());
    expect(document.body.querySelector("[data-shortcuts-dialog]")).not.toBeNull();
  });
});
