// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "./Sidebar";

const sidebarContext = vi.hoisted(() => ({ isMobile: false }));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: sidebarContext.isMobile, setSidebarOpen: vi.fn() }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Research Company", issuePrefix: "RES" },
  }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined, isLoading: false, isError: false, isFetching: false, isStale: false }),
}));

vi.mock("./SidebarAgents", () => ({
  SidebarAgents: () => <div data-testid="sidebar-agents" />,
}));
vi.mock("./SidebarProjects", () => ({
  SidebarProjects: () => <div data-testid="sidebar-projects" />,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TOOLS_TOGGLE_SELECTOR = 'button[aria-label="운영 · 관리 도구"]';
const TOOLS_OPEN_STORAGE_KEY = "paperwork:sidebar-tools-open";

let host: HTMLDivElement;
let root: Root;

async function renderSidebar(initialEntry = "/RES/missions") {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <Sidebar />
      </MemoryRouter>,
    );
  });
}

function toolsToggle(): HTMLButtonElement {
  const button = host.querySelector<HTMLButtonElement>(TOOLS_TOGGLE_SELECTOR);
  if (!button) throw new Error("운영 · 관리 도구 toggle button not found");
  return button;
}

function link(href: string): HTMLAnchorElement | null {
  return host.querySelector<HTMLAnchorElement>(`a[href="${href}"]`);
}

function classes(element: Element | null): Set<string> {
  return new Set((element?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean));
}

function menuBody(): HTMLElement {
  const body = host.querySelector<HTMLElement>(".cockpit-sidebar-nav");
  if (!body) throw new Error("sidebar menu body not found");
  return body;
}

function agentsRegion(): HTMLElement {
  const region = host.querySelector<HTMLElement>('[data-testid="sidebar-agents"]')?.parentElement;
  if (!region) throw new Error("agents region not found");
  return region;
}

function toolsContent(): HTMLElement {
  const contentId = toolsToggle().getAttribute("aria-controls");
  const content = contentId ? document.getElementById(contentId) : null;
  if (!content) throw new Error("tools content not found");
  return content;
}

beforeEach(() => {
  sidebarContext.isMobile = false;
  window.localStorage.clear();
  window.history.replaceState({}, "", "/");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("SidebarSimplified (Stage 31B W2)", () => {
  it("shows the 4 primary workspace items immediately on default render without Inbox", async () => {
    await renderSidebar();
    expect(link("/channels")).not.toBeNull();
    expect(link("/RES/missions")).not.toBeNull();
    expect(link("/RES/agents")).not.toBeNull();
    expect(link("/RES/inbox")).toBeNull();
    expect(link("/RES/company/settings")).not.toBeNull();
    expect(link("/RES/missions")!.textContent).toContain("Missions");
    expect(host.querySelector('nav[aria-label="워크스페이스"]')?.textContent).not.toContain("Inbox");
  });

  it("collapses 운영 · 관리 도구 by default and hides secondary admin items", async () => {
    await renderSidebar();
    const toggle = toolsToggle();
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(link("/RES/dashboard")).toBeNull();
    expect(link("/RES/workflows")).toBeNull();
    expect(link("/scheduler")).toBeNull();
    expect(window.localStorage.getItem(TOOLS_OPEN_STORAGE_KEY)).toBeNull();
  });

  it("expands secondary admin items on click and persists the open preference", async () => {
    await renderSidebar();
    await act(async () => {
      toolsToggle().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(toolsToggle().getAttribute("aria-expanded")).toBe("true");
    for (const href of ["/RES/dashboard", "/RES/issues", "/RES/workflows", "/worktree/rules", "/scheduler", "/RES/projects"]) {
      expect(link(href)).not.toBeNull();
    }
    expect(window.localStorage.getItem(TOOLS_OPEN_STORAGE_KEY)).toBe("true");
  });

  it("restores the persisted open state on remount", async () => {
    window.localStorage.setItem(TOOLS_OPEN_STORAGE_KEY, "true");
    await renderSidebar("/RES/quality");
    expect(toolsToggle().getAttribute("aria-expanded")).toBe("true");
    expect(link("/RES/quality")).not.toBeNull();
  });

  it("hides duplicate personal-endpoints and channel-config links even when expanded", async () => {
    await renderSidebar();
    const hiddenLegacy = ["/RES/personal-endpoints", "/channel-config"] as const;
    for (const href of hiddenLegacy) expect(link(href)).toBeNull();
    expect(link("/RES/bots")).toBeNull();
    expect(link("/channels")?.textContent).toBe("Threads");
    expect(Array.from(host.querySelectorAll('nav[aria-label="워크스페이스"] a'), (item) => item.textContent))
      .toEqual(["Threads", "Missions", "Agents", "Settings"]);

    await act(async () => {
      toolsToggle().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const contentId = toolsToggle().getAttribute("aria-controls")!;
    expect(link("/RES/bots")?.textContent).toBe("Bots");
    expect(document.getElementById(contentId)?.contains(link("/RES/bots"))).toBe(true);
    for (const href of hiddenLegacy) expect(link(href)).toBeNull();
    expect(link("/RES/learning-review")).toBeNull();
    expect(link("/RES/workspace-primitives")).toBeNull();
  });

  it.each(["/RES/bots"])(
    "shows the active dot on %s only while tools are collapsed",
    async (pathname) => {
      window.history.replaceState({}, "", pathname);
      await renderSidebar(pathname);
      expect(toolsToggle().getAttribute("aria-expanded")).toBe("false");
      expect(toolsToggle().querySelector("[data-tools-active]")).not.toBeNull();

      await act(async () => {
        toolsToggle().dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(link(pathname)?.getAttribute("aria-current")).toBe("page");
      expect(toolsToggle().querySelector("[data-tools-active]")).toBeNull();

      await act(async () => {
        toolsToggle().dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(link(pathname)).toBeNull();
      expect(toolsToggle().querySelector("[data-tools-active]")).not.toBeNull();
    },
  );

  it("marks a collapsed tools toggle with an active dot only on secondary routes", async () => {
    window.history.replaceState({}, "", "/RES/quality");
    await renderSidebar("/RES/quality");
    expect(toolsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(toolsToggle().querySelector("[data-tools-active]")).not.toBeNull();

    window.history.replaceState({}, "", "/RES/missions");
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/RES/missions"]}>
          <Sidebar />
        </MemoryRouter>,
      );
    });
    expect(toolsToggle().querySelector("[data-tools-active]")).toBeNull();
  });

  it("does not pollute sidebar links with /CHANNEL-CONFIG when on /channel-config", async () => {
    window.history.replaceState({}, "", "/channel-config");
    await renderSidebar("/channel-config");
    expect(link("/RES/missions")).not.toBeNull();
    expect(link("/CHANNEL-CONFIG/missions")).toBeNull();
    expect(toolsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(toolsToggle().querySelector("[data-tools-active]")).not.toBeNull();

    await act(async () => {
      toolsToggle().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(link("/RES/dashboard")).not.toBeNull();
    expect(link("/CHANNEL-CONFIG/dashboard")).toBeNull();
    expect(link("/channel-config")).toBeNull();
  });

  it("makes the mobile menu body the only scroll area with natural-height agents and tools", async () => {
    sidebarContext.isMobile = true;
    window.localStorage.setItem(TOOLS_OPEN_STORAGE_KEY, "true");
    await renderSidebar();

    const body = classes(menuBody());
    expect(body.has("min-h-0")).toBe(true);
    expect(body.has("flex-1")).toBe(true);
    expect(body.has("overflow-y-auto")).toBe(true);
    expect(body.has("overscroll-contain")).toBe(true);

    const agents = classes(agentsRegion());
    expect(agents.has("overflow-y-auto")).toBe(false);
    expect(agents.has("flex-1")).toBe(false);
    expect(agents.has("shrink-0")).toBe(true);
    expect(agents.has("min-h-36")).toBe(false);

    const tools = classes(toolsContent());
    expect(tools.has("max-h-[40vh]")).toBe(false);
    expect(tools.has("overflow-y-auto")).toBe(false);
    expect(toolsContent().contains(host.querySelector('[data-testid="sidebar-projects"]'))).toBe(true);
  });

  it("keeps the desktop agents region scrolling and the tools capped at 40vh", async () => {
    window.localStorage.setItem(TOOLS_OPEN_STORAGE_KEY, "true");
    await renderSidebar();

    const agents = classes(agentsRegion());
    expect(agents.has("min-h-36")).toBe(true);
    expect(agents.has("min-h-0")).toBe(false);
    expect(agents.has("flex-1")).toBe(true);
    expect(agents.has("overflow-y-auto")).toBe(true);
    expect(agents.has("scrollbar-auto-hide")).toBe(true);

    const tools = classes(toolsContent());
    expect(tools.has("max-h-[40vh]")).toBe(true);
    expect(tools.has("overflow-y-auto")).toBe(true);
    expect(tools.has("scrollbar-auto-hide")).toBe(true);
  });

  it.each([
    { label: "mobile", isMobile: true },
    { label: "desktop", isMobile: false },
  ])("makes the $label menu body the scrollport with overscroll containment", async ({ isMobile }) => {
    sidebarContext.isMobile = isMobile;
    await renderSidebar();

    const body = classes(menuBody());
    expect(body.has("overflow-y-auto")).toBe(true);
    expect(body.has("overscroll-contain")).toBe(true);
  });
});
