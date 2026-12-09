// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileBottomNav } from "../components/MobileBottomNav";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "../components/ui/sheet";
import { INSPECTOR_TOGGLE_EVENT, PropertiesPanel, useInspectorController } from "../components/PropertiesPanel";
import { PanelProvider, usePanel } from "../context/PanelContext";

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "co-1", selectedCompany: null, canWrite: true }),
}));
vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({ openNewIssue: vi.fn() }),
}));
vi.mock("../hooks/useInboxBadge", () => ({
  useInboxBadge: () => ({ inbox: 4 }),
}));
vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: vi.fn().mockResolvedValue([]),
    log: vi.fn().mockResolvedValue({ runId: "", store: "mem", logRef: "", content: "" }),
    workspaceOperations: vi.fn().mockResolvedValue([]),
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

function mockViewport(widthPx: number) {
  Object.defineProperty(window, "innerWidth", { value: widthPx, configurable: true });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => {
      const maxMatch = query.match(/max-width:\s*(\d+)px/);
      const minMatch = query.match(/min-width:\s*(\d+)px/);
      const matches = maxMatch ? widthPx <= Number(maxMatch[1]) : minMatch ? widthPx >= Number(minMatch[1]) : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
}

function PropertiesHarness({ initialContent }: { initialContent?: ReactNode }) {
  const { openPanel } = usePanel();
  const controller = useInspectorController();
  useEffect(() => {
    if (initialContent) openPanel(initialContent);
  }, [initialContent, openPanel]);
  return <PropertiesPanel controller={controller} />;
}

describe("UI Round 7 Track 2: MobileBottomNav, Safe-Area Sheet & Mobile Inspector", () => {
  let host: HTMLDivElement;
  let root: Root;
  let qc: QueryClient;

  const renderNode = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/missions"]}>
          <QueryClientProvider client={qc}>{node}</QueryClientProvider>
        </MemoryRouter>,
      );
    });
  };

  beforeEach(() => {
    localStorage.clear();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    document.body.innerHTML = "";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    qc.clear();
    host.remove();
  });

  it("MobileBottomNav applies horizontal + bottom safe-area insets and 44px touch targets", async () => {
    await renderNode(<MobileBottomNav visible />);
    const nav = host.querySelector<HTMLElement>('nav[aria-label="Mobile navigation"]')!;
    expect(nav.className).toContain("pb-[env(safe-area-inset-bottom)]");
    expect(nav.className).toContain("pl-[env(safe-area-inset-left)]");
    expect(nav.className).toContain("pr-[env(safe-area-inset-right)]");

    const targets = Array.from(nav.querySelectorAll<HTMLElement>("a, button"));
    expect(targets.length).toBe(5);
    for (const el of targets) {
      expect(el.className).toContain("min-h-[44px]");
      expect(el.className).toContain("min-w-[44px]");
      expect(el.className).toContain("focus-visible:ring-2");
    }
    for (const svg of Array.from(nav.querySelectorAll("svg"))) {
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("SheetContent provides safe-area insets, max-h-[90dvh] bottom variant, and 44px close target", async () => {
    const onOpenChange = vi.fn();
    await renderNode(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="bottom">
          <SheetHeader>
            <SheetTitle>Filters</SheetTitle>
            <SheetDescription>Filter sheet</SheetDescription>
          </SheetHeader>
        </SheetContent>
      </Sheet>,
    );

    const dialog = document.body.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
    expect(dialog.className).toContain("max-h-[90dvh]");
    expect(dialog.className).toContain("pb-[env(safe-area-inset-bottom)]");
    expect(dialog.className).toContain("pl-[env(safe-area-inset-left)]");
    expect(dialog.className).toContain("pr-[env(safe-area-inset-right)]");

    const closeBtn = document.body.querySelector<HTMLButtonElement>('[data-slot="sheet-close"]')!;
    expect(closeBtn.type).toBe("button");
    expect(closeBtn.getAttribute("aria-label")).toBe("Close");
    expect(closeBtn.className).toContain("min-h-[44px]");
    expect(closeBtn.className).toContain("min-w-[44px]");

    await act(async () => closeBtn.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("PropertiesPanel mounts a mobile bottom Sheet wrapping InspectorSidePanel when toggled open", async () => {
    mockViewport(390);
    await renderNode(
      <PanelProvider>
        <PropertiesHarness initialContent={<div>모바일 속성 본문</div>} />
      </PanelProvider>,
    );

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      window.dispatchEvent(new CustomEvent(INSPECTOR_TOGGLE_EVENT));
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.className).toContain("max-h-[90dvh]");
    expect(dialog.className).toContain("pb-[env(safe-area-inset-bottom)]");
    expect(dialog.textContent).toContain("인스펙터");
    expect(dialog.textContent).toContain("모바일 속성 본문");
    expect(dialog.textContent).toContain("실시간 작업");

    const closeBtn = dialog.querySelector<HTMLButtonElement>('[data-slot="sheet-close"]')!;
    expect(closeBtn.className).toContain("min-h-[44px]");
    await act(async () => closeBtn.click());
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("PropertiesPanel keeps desktop md:flex side panel without mounting mobile Sheet", async () => {
    mockViewport(1440);
    await renderNode(
      <PanelProvider>
        <PropertiesHarness initialContent={<div>데스크톱 속성 본문</div>} />
      </PanelProvider>,
    );

    const aside = host.querySelector("aside")!;
    expect(aside.className).toContain("md:flex");
    expect(aside.textContent).toContain("데스크톱 속성 본문");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });
});
