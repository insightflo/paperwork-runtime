// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, useToast, type ToastInput } from "../context/ToastContext";
import { ToastViewport } from "../components/ToastViewport";
import { CommandPalette } from "../components/CommandPalette";
import { OPEN_SHORTCUTS_EVENT, TOGGLE_SIDEBAR_EVENT, useToggleSidebarEvent } from "../components/LayoutChrome";
import { PAPERWORK_INSPECTOR_TOGGLE_EVENT } from "../components/command-palette-items";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  setSelectedCompanyId: vi.fn(),
  toggleTheme: vi.fn(),
  toggleSidebar: vi.fn(),
  setSidebarOpen: vi.fn(),
  issuesList: vi.fn(),
  companies: [
    { id: "c-1", name: "Acme", issuePrefix: "AC", status: "active" },
    { id: "c-2", name: "Beta", issuePrefix: "BT", status: "active" },
  ],
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => mocks.navigate };
});
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: mocks.companies, selectedCompanyId: "c-1", selectedCompany: mocks.companies[0],
    canWrite: true, setSelectedCompanyId: mocks.setSelectedCompanyId,
  }),
}));
vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({ openNewMission: vi.fn(), openNewIssue: vi.fn(), openNewAgent: vi.fn(), openNewProject: vi.fn() }),
}));
vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: mocks.setSidebarOpen, toggleSidebar: mocks.toggleSidebar }),
}));
vi.mock("../context/ThemeContext", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn(), toggleTheme: mocks.toggleTheme }),
}));
vi.mock("../api/issues", () => ({
  ACTIVE_ISSUE_STATUS_FILTER: "backlog,todo,in_progress,in_review,blocked",
  issuesApi: { list: (...args: unknown[]) => mocks.issuesList(...args) },
}));
vi.mock("../api/agents", () => ({ agentsApi: { list: () => Promise.resolve([]) } }));
vi.mock("../api/missions", () => ({ missionsApi: { list: () => Promise.resolve([]) } }));
vi.mock("../api/projects", () => ({ projectsApi: { list: () => Promise.resolve([]) } }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
}
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};

function setNativeInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function ToastTrigger({ input }: { input: ToastInput }) {
  const { pushToast } = useToast();
  useEffect(() => { pushToast(input); }, [input, pushToast]);
  return null;
}

function SidebarEventProbe({ onToggle }: { onToggle: () => void }) {
  useToggleSidebarEvent(onToggle);
  return null;
}

describe("UI/UX Round 1 Unit A: Toast Ergonomics & CommandPalette", () => {
  let host: HTMLDivElement;
  let root: Root;

  const renderNode = async (node: ReactNode) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<MemoryRouter><QueryClientProvider client={qc}>{node}</QueryClientProvider></MemoryRouter>);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.issuesList.mockResolvedValue([]);
    document.body.innerHTML = "";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    host.remove();
  });

  it("ToastViewport supports Undo callback action, dismisses on click, and uses non-overlapping placement", async () => {
    const onUndo = vi.fn();
    const toastInput: ToastInput = { id: "t-undo", title: "Archived task", ttlMs: 4000, action: { label: "Undo", onClick: onUndo } };
    await renderNode(<ToastProvider><ToastTrigger input={toastInput} /><ToastViewport /></ToastProvider>);

    const aside = host.querySelector('aside[aria-live="polite"]');
    expect(aside?.className).toContain("bottom-[calc(4.75rem+env(safe-area-inset-bottom))]");
    expect(aside?.className).toContain("md:left-[64px]");

    const undoBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Undo");
    expect(undoBtn).toBeDefined();
    await act(async () => undoBtn!.click());
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(host.querySelector("li")).toBeNull();
  });

  it("ToastProvider pauses auto-dismiss on hover/focus-within and resumes remaining TTL on leave/blur", async () => {
    vi.useFakeTimers();
    const toastInput: ToastInput = { id: "t-pause", title: "Saved draft", ttlMs: 3000 };
    await renderNode(<ToastProvider><ToastTrigger input={toastInput} /><ToastViewport /></ToastProvider>);

    const item = host.querySelector("li")!;
    await act(async () => { vi.advanceTimersByTime(1500); });
    expect(host.querySelector("li")).not.toBeNull();

    await act(async () => { item.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(host.querySelector("li")).not.toBeNull();

    await act(async () => { item.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); });
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(host.querySelector("li")).not.toBeNull();

    const dismissBtn = item.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')!;
    await act(async () => { dismissBtn.focus(); });
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(host.querySelector("li")).not.toBeNull();

    await act(async () => { dismissBtn.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: document.body })); });
    await act(async () => { vi.advanceTimersByTime(499); });
    expect(host.querySelector("li")).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(2); });
    expect(host.querySelector("li")).toBeNull();
  });

  it("CommandPalette toggles on Cmd+K (including CapsLock K), exposes new pages/actions, and omits /goals", async () => {
    await renderNode(<CommandPalette />);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true })); });

    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    for (const label of ["Threads", "Approvals", "Org", "Wiki", "Toggle Theme", "Toggle Sidebar", "Toggle Inspector", "Keyboard Shortcuts", "Beta"]) {
      expect(dialog.textContent).toContain(label);
    }
    expect(document.body.innerHTML).not.toContain("/goals");
    expect(document.body.innerHTML).not.toContain(">Goals<");

    const kbdTexts = Array.from(dialog.querySelectorAll('kbd[aria-hidden="true"]')).map((el) => el.textContent);
    expect(kbdTexts).toEqual(expect.arrayContaining(["C", "[", "]", "?"]));

    const inspectorListener = vi.fn();
    const shortcutsListener = vi.fn();
    const sidebarListener = vi.fn();
    const syntheticKeys: string[] = [];
    const onKey = (e: KeyboardEvent) => { if (!e.metaKey && !e.ctrlKey) syntheticKeys.push(e.key); };
    window.addEventListener(PAPERWORK_INSPECTOR_TOGGLE_EVENT, inspectorListener);
    window.addEventListener(OPEN_SHORTCUTS_EVENT, shortcutsListener);
    window.addEventListener(TOGGLE_SIDEBAR_EVENT, sidebarListener);
    document.addEventListener("keydown", onKey);

    const clickItem = async (text: string) => {
      const el = Array.from(document.body.querySelectorAll<HTMLElement>('[data-slot="command-item"]')).find((n) => n.textContent?.includes(text));
      expect(el).toBeDefined();
      await act(async () => { el!.click(); });
    };

    await clickItem("Toggle Inspector");
    expect(inspectorListener).toHaveBeenCalledTimes(1);

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "K", metaKey: true })); });
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "K", metaKey: true })); });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
    await clickItem("Keyboard Shortcuts");
    expect(shortcutsListener).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true })); });
    await clickItem("Toggle Sidebar");
    expect(sidebarListener).toHaveBeenCalledTimes(1);
    expect(syntheticKeys).not.toContain("?");
    expect(syntheticKeys).not.toContain("[");

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true })); });
    await clickItem("Toggle Theme");
    expect(mocks.toggleTheme).toHaveBeenCalledTimes(1);

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true })); });
    await clickItem("Beta");
    expect(mocks.setSelectedCompanyId).toHaveBeenCalledWith("c-2");

    window.removeEventListener(PAPERWORK_INSPECTOR_TOGGLE_EVENT, inspectorListener);
    window.removeEventListener(OPEN_SHORTCUTS_EVENT, shortcutsListener);
    window.removeEventListener(TOGGLE_SIDEBAR_EVENT, sidebarListener);
    document.removeEventListener("keydown", onKey);
  });

  it("useToggleSidebarEvent subscribes to TOGGLE_SIDEBAR_EVENT and cleans up on unmount", async () => {
    const onToggle = vi.fn();
    await renderNode(<SidebarEventProbe onToggle={onToggle} />);
    await act(async () => { window.dispatchEvent(new CustomEvent(TOGGLE_SIDEBAR_EVENT)); });
    expect(onToggle).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    root = createRoot(host);
    window.dispatchEvent(new CustomEvent(TOGGLE_SIDEBAR_EVENT));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("CommandPalette debounces remote issue search by 200ms and shows loading state without premature empty flash", async () => {
    vi.useFakeTimers();
    let resolveSearch!: (items: Array<{ id: string; identifier: string; title: string; assigneeAgentId: null }>) => void;
    mocks.issuesList.mockImplementation((_companyId: string, params?: { q?: string }) =>
      params?.q ? new Promise((resolve) => { resolveSearch = resolve; }) : Promise.resolve([]),
    );

    await renderNode(<CommandPalette />);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true })); });
    const input = document.body.querySelector<HTMLInputElement>('input[aria-label^="Search"]')!;
    await act(async () => { setNativeInputValue(input, "xyz-remote-only"); });

    expect(mocks.issuesList.mock.calls.some(([, params]) => Boolean((params as { q?: string })?.q))).toBe(false);
    expect(document.body.textContent).toContain("Searching…");
    expect(document.body.textContent).not.toContain("No results found.");

    await act(async () => { vi.advanceTimersByTime(200); });
    expect(mocks.issuesList).toHaveBeenCalledWith("c-1", { q: "xyz-remote-only" });
    expect(document.body.textContent).toContain("Searching…");
    expect(document.body.textContent).not.toContain("No results found.");

    await act(async () => {
      resolveSearch([{ id: "iss-1", identifier: "AC-99", title: "xyz-remote-only task", assigneeAgentId: null }]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(document.body.textContent).toContain("AC-99");
    expect(document.body.textContent).toContain("xyz-remote-only task");
  });
});
