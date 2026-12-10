// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMAND_PALETTE_PAGES } from "../components/command-palette-items";
import { MobileBottomNav } from "../components/MobileBottomNav";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const companyState = vi.hoisted(() => ({
  selectedCompanyId: "co-1",
  selectedCompany: { id: "co-1", issuePrefix: "PAP", name: "Paperwork" },
  canWrite: true,
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => companyState,
}));
vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({ openNewIssue: vi.fn() }),
}));
vi.mock("../hooks/useInboxBadge", () => ({
  useInboxBadge: () => ({ inbox: 2 }),
}));

describe("Bot-10R R01 (#1517) Shell, Routes, Command Palette & MobileBottomNav", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    companyState.canWrite = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("routes /:companyPrefix/channels to CollabChannels while keeping legacy channel-config & personal-endpoints routes", () => {
    const appSource = readFileSync(resolve(import.meta.dirname, "../App.tsx"), "utf8");
    const lines = appSource.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
    expect(lines).toBeLessThanOrEqual(444);

    // R01-01: boardRoutes maps channels -> CollabChannels (not Navigate to /channel-config)
    expect(appSource).toContain('<Route path="channels" element={lazyRoute(<CollabChannels />)} />');
    expect(appSource).toContain('<Route path="channels/:channelId" element={lazyRoute(<CollabChannels />)} />');
    expect(appSource).not.toContain('<Route path="channels" element={<Navigate to="/channel-config" replace />} />');

    // R01-07: backward-compatible routes remain intact
    expect(appSource).toContain('<Route path="channel-config" element={<Navigate to="/channel-config" replace />} />');
    expect(appSource).toContain('<Route path="channel-config" element={<Layout />}>');
    expect(appSource).toContain('<Route path="personal-endpoints" element={lazyRoute(<PersonalEndpoints />)} />');
    expect(appSource).toContain('"personal-endpoints"');
  });

  it("exposes Personal Endpoints and External IM Channels entries in COMMAND_PALETTE_PAGES", () => {
    const byPath = new Map(COMMAND_PALETTE_PAGES.map((item) => [item.path, item]));
    const endpoints = byPath.get("/bots?tab=endpoints");
    const external = byPath.get("/bots?tab=external-channels");
    const threads = byPath.get("/channels");
    const bots = byPath.get("/bots");

    expect(endpoints?.label).toContain("개인 단말 봇");
    expect(endpoints?.label).toContain("Personal Endpoints");
    expect(external?.label).toContain("외부 IM 채널");
    expect(external?.label).toContain("Telegram");
    expect(threads?.label).toBe("Threads");
    expect(threads?.keywords).toContain("스레드");
    expect(bots?.label).toBe("Bots");
    expect(bots?.keywords).toContain("공유 채널");

    const src = readFileSync(resolve(import.meta.dirname, "../components/command-palette-items.ts"), "utf8");
    expect(src.split("\n").length).toBeLessThan(250);
  });

  it("renders a /bots entry in MobileBottomNav with 5 columns for writers and 4 columns fail-closed for viewers", async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/PAP/bots"]}>
          <MobileBottomNav visible />
        </MemoryRouter>,
      );
    });

    const nav = host.querySelector<HTMLElement>('nav[aria-label="Mobile navigation"]')!;
    const grid = nav.firstElementChild as HTMLElement;
    const botsLink = nav.querySelector<HTMLAnchorElement>('a[href="/PAP/bots"]');
    expect(botsLink).not.toBeNull();
    expect(botsLink?.textContent).toContain("Bots");
    expect(botsLink?.getAttribute("aria-current")).toBe("page");
    expect(nav.querySelectorAll("a, button").length).toBe(5);
    expect(grid.className).toContain("grid-cols-5");

    companyState.canWrite = false;
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/PAP/bots"]}>
          <MobileBottomNav visible />
        </MemoryRouter>,
      );
    });

    expect(nav.querySelectorAll("a, button").length).toBe(4);
    expect(grid.className).toContain("grid-cols-4");
    expect(nav.querySelector('a[href="/PAP/bots"]')).not.toBeNull();
    expect([...nav.querySelectorAll("button")].some((b) => b.textContent?.includes("Create"))).toBe(false);

    const navSrc = readFileSync(resolve(import.meta.dirname, "../components/MobileBottomNav.tsx"), "utf8");
    expect(navSrc.split("\n").length).toBeLessThan(150);
  });
});
