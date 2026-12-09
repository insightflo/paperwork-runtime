// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GO_TO_CHORD_PATHS, useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { KeyboardShortcutsDialog } from "../components/KeyboardShortcutsDialog";
import { isInboxShortcutBlocked } from "../components/inbox/InboxQuickSearch";
import { OPEN_SHORTCUTS_EVENT, SidebarFooterBar, useOpenShortcutsEvent } from "../components/LayoutChrome";
import {
  hasOpenModal,
  hasPageNumberShortcutScope,
  isEditableShortcutTarget,
  isShortcutBlocked,
} from "../lib/shortcut-guard";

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
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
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

  it("detects open dialog, alertdialog, aria-modal, and editable targets via unified shortcut-guard", () => {
    expect(hasOpenModal()).toBe(false);
    const modalSpecs: Array<Record<string, string>> = [
      { role: "dialog", "data-state": "open" },
      { role: "alertdialog", "data-state": "open" },
      { "aria-modal": "true" },
    ];
    for (const attrs of modalSpecs) {
      const el = document.createElement("div");
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      document.body.append(el);
      expect(hasOpenModal()).toBe(true);
      expect(isInboxShortcutBlocked(document.body)).toBe(true);
      const evt = new KeyboardEvent("keydown", { key: "/" });
      expect(isShortcutBlocked(evt)).toBe(true);
      expect(isShortcutBlocked(evt, { allowInOpenModal: true })).toBe(false);
      el.remove();
      expect(hasOpenModal()).toBe(false);
    }

    const editableNodes = [
      document.createElement("input"),
      document.createElement("textarea"),
      document.createElement("select"),
      Object.assign(document.createElement("div"), { contentEditable: "true" }),
      (() => { const el = document.createElement("div"); el.setAttribute("role", "textbox"); return el; })(),
      (() => { const el = document.createElement("button"); el.setAttribute("role", "combobox"); return el; })(),
    ];
    for (const node of editableNodes) {
      expect(isEditableShortcutTarget(node)).toBe(true);
      expect(isInboxShortcutBlocked(node)).toBe(true);
    }
    expect(isEditableShortcutTarget(document.createElement("button"))).toBe(false);
    expect(isShortcutBlocked(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }))).toBe(true);
    expect(isShortcutBlocked(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }), { allowModified: true })).toBe(false);
    expect(isShortcutBlocked(new KeyboardEvent("keydown", { key: "a", isComposing: true }))).toBe(true);
  });

  it("yields digits 1-4 when [data-pw-number-shortcuts=page] is present and switches workspaces when absent", async () => {
    const onNavigateWorkspace = vi.fn();
    await mountHarness({ onNavigateWorkspace });

    expect(hasPageNumberShortcutScope()).toBe(false);
    await act(async () => {
      for (const key of ["1", "2", "3", "4", "5"]) expect(pressKey(document.body, key).defaultPrevented).toBe(true);
    });
    expect(onNavigateWorkspace.mock.calls.map(([idx]) => idx)).toEqual([1, 2, 3, 4, 5]);
    onNavigateWorkspace.mockClear();

    const scope = document.createElement("div");
    scope.setAttribute("data-pw-number-shortcuts", "page");
    document.body.append(scope);
    expect(hasPageNumberShortcutScope()).toBe(true);

    await act(async () => {
      for (const key of ["1", "2", "3", "4"]) expect(pressKey(document.body, key).defaultPrevented).toBe(false);
      expect(pressKey(document.body, "5").defaultPrevented).toBe(true);
    });
    expect(onNavigateWorkspace.mock.calls.map(([idx]) => idx)).toEqual([5]);

    scope.remove();
    expect(hasPageNumberShortcutScope()).toBe(false);
    await act(async () => { expect(pressKey(document.body, "2").defaultPrevented).toBe(true); });
    expect(onNavigateWorkspace).toHaveBeenLastCalledWith(2);
  });

  it("documents 1-4, R, Esc, S, P, A, X triage bindings under Lists & Triage without /goals", async () => {
    await mountHarness();
    await act(async () => pressKey(document.body, "?", { shiftKey: true }));

    const section = document.body.querySelector('section[aria-labelledby="shortcuts-group-lists-triage"]');
    expect(section).not.toBeNull();
    const keys = Array.from(section!.querySelectorAll("kbd")).map((el) => el.textContent?.trim());
    for (const expected of ["1–4", "R", "Esc", "S", "P", "A", "X"]) {
      expect(keys).toContain(expected);
    }
    expect(section!.textContent).toContain("Filter tabs / pick decision option");
    expect(section!.textContent).toContain("Retry failed run in Inbox");
    expect(section!.textContent).toContain("Clear selection / close detail");
    expect(section!.textContent).not.toContain("/goals");
    expect(section!.textContent).not.toContain("Goals");
  });
});
