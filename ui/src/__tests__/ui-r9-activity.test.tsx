// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityEvent } from "@paperwork/shared";
import { Activity, buildActivityUrlSearch, readActivityUrlState } from "../pages/Activity";
import { ActivityRow } from "../components/ActivityRow";
import { buildActivityCsv, matchesActivityPeriod, sanitizeCsvCell } from "../components/activity/ActivityFilterBar";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = Date.now();
const EVENTS: ActivityEvent[] = [
  { id: "ev-1", companyId: "c1", actorType: "agent", actorId: "a1", action: "agent.resumed", entityType: "agent", entityId: "a1", agentId: "a1", runId: null, details: { note: "fresh" }, createdAt: new Date(NOW - 2 * 3_600_000) },
  { id: "ev-2", companyId: "c1", actorType: "user", actorId: "u1", action: "mission.updated", entityType: "mission", entityId: "m1", agentId: null, runId: null, details: { note: "week" }, createdAt: new Date(NOW - 4 * 86_400_000) },
  { id: "ev-3", companyId: "c1", actorType: "system", actorId: "sys", action: "worktree.cleaned", entityType: "worktree", entityId: "w1", agentId: null, runId: null, details: { note: "old" }, createdAt: new Date(NOW - 45 * 86_400_000) },
];

vi.mock("../api/client", () => ({
  api: {
    get: (url: string) => Promise.resolve(url.includes("/activity?") ? EVENTS : []),
  },
}));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "c1", selectedCompany: null }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  window.history.replaceState(null, "", "/activity");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState(null, "", "/activity");
  vi.restoreAllMocks();
});

describe("UI-R9-T3 Activity URL sync & period filter", () => {
  it("parses and serializes ?category=&q=&period=&page= while preserving unrelated params", () => {
    const qs = buildActivityUrlSearch("?tab=audit&foo=1", { category: "mission", q: "alpha", period: "7d", page: 2 });
    expect(qs).toBe("?tab=audit&foo=1&category=mission&q=alpha&period=7d&page=2");
    expect(readActivityUrlState(qs)).toEqual({ category: "mission", q: "alpha", period: "7d", page: 2 });
    expect(readActivityUrlState("?category=bad&period=99d&page=0")).toEqual({ category: "all", q: "", period: "all", page: 1 });
    expect(buildActivityUrlSearch(qs, { category: "all", q: "", period: "all", page: 1 })).toBe("?tab=audit&foo=1");
  });

  it("filters by period, syncs URL, resets filters, and handles popstate without extra replaceState", async () => {
    window.history.replaceState(null, "", "/activity?keep=yes#feed");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={qc}><MemoryRouter><Activity /></MemoryRouter></QueryClientProvider>);
    });
    await flush();

    expect(matchesActivityPeriod(EVENTS[0].createdAt, "24h", NOW)).toBe(true);
    expect(matchesActivityPeriod(EVENTS[1].createdAt, "24h", NOW)).toBe(false);
    expect(matchesActivityPeriod(EVENTS[1].createdAt, "7d", NOW)).toBe(true);
    expect(matchesActivityPeriod(EVENTS[2].createdAt, "30d", NOW)).toBe(false);

    const period24h = host.querySelector<HTMLButtonElement>('button[data-period="24h"]')!;
    await act(async () => period24h.click());
    expect(new URLSearchParams(window.location.search).get("period")).toBe("24h");
    expect(new URLSearchParams(window.location.search).get("keep")).toBe("yes");
    expect(window.location.hash).toBe("#feed");
    expect(host.querySelectorAll('button[aria-label^="Copy JSON for "]')).toHaveLength(1);

    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="활동 검색"]')!;
    await act(async () => setInputValue(searchInput, "fresh"));
    expect(new URLSearchParams(window.location.search).get("q")).toBe("fresh");

    const resetBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Reset filters"]')!;
    await act(async () => resetBtn.click());
    expect(window.location.search).toBe("?keep=yes");
    expect(host.querySelectorAll('button[aria-label^="Copy JSON for "]')).toHaveLength(3);

    const replaceSpy = vi.spyOn(window.history, "replaceState");
    window.history.replaceState(null, "", "/activity?keep=yes&category=mission&period=7d#feed");
    replaceSpy.mockClear();
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLButtonElement>('button[data-period="7d"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelectorAll('button[aria-label^="Copy JSON for "]')).toHaveLength(1);
    qc.clear();
  });
});

describe("UI-R9-T3 Self-contained formula-safe CSV export", () => {
  it("neutralizes =+-@ formulas and quotes RFC 4180 special chars without importing csvExport.ts", () => {
    expect(sanitizeCsvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(sanitizeCsvCell("+cmd|' /C calc'!A0")).toBe("'+cmd|' /C calc'!A0");
    expect(sanitizeCsvCell("-1+2")).toBe("'-1+2");
    expect(sanitizeCsvCell("@IMPORT")).toBe("'@IMPORT");
    expect(sanitizeCsvCell('hello, "world"\nnext')).toBe('"hello, ""world""\nnext"');

    const csv = buildActivityCsv([{
      ...EVENTS[0],
      action: "=HYPERLINK(\"http://evil\",\"click\")",
      details: { note: "a,b" },
    }]);
    const [header, row] = csv.split("\r\n");
    expect(header).toBe("id,createdAt,actorType,actorId,action,entityType,entityId,agentId,runId,details");
    expect(row).toContain('"\'=HYPERLINK(""http://evil"",""click"")"');
    expect(row).toContain('"{""note"":""a,b""}"');
  });
});

describe("UI-R9-T3 ActivityRow Copy JSON & aria-live + token hygiene", () => {
  it("copies event JSON on click and announces feedback via aria-live=polite", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ActivityRow event={EVENTS[0]} agentMap={new Map()} entityNameMap={new Map([["agent:a1", "Alpha"]])} showCopyJson />
        </MemoryRouter>,
      );
    });

    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy JSON for agent.resumed"]')!;
    expect(copyBtn.type).toBe("button");
    expect(copyBtn.closest("a")).toBeNull();
    await act(async () => copyBtn.click());
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(EVENTS[0], null, 2));
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toContain("Activity JSON copied");
  });

  it("keeps zero raw hex color literals, zero slate-* classes, and zero csvExport imports", () => {
    const rootDir = resolve(__dirname, "..");
    const files = ["pages/Activity.tsx", "components/ActivityRow.tsx", "components/activity/ActivityFilterBar.tsx"];
    for (const rel of files) {
      const src = readFileSync(resolve(rootDir, rel), "utf8");
      expect(src, `${rel} raw hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(src, `${rel} slate-*`).not.toMatch(/\bslate-/);
    }
    const barSrc = readFileSync(resolve(rootDir, "components/activity/ActivityFilterBar.tsx"), "utf8");
    expect(barSrc).not.toContain("csvExport");
  });
});
