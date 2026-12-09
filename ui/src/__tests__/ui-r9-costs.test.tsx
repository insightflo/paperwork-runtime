// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetAlertBar, resolveBudgetAlertState } from "../components/costs/BudgetAlertBar";
import {
  parseDateRangeFromSearch,
  serializeDateRangeToSearch,
  useDateRange,
  type DatePreset,
} from "../hooks/useDateRange";
import { UTF8_BOM, downloadCsv, escapeCsvCell, sanitizeCsvCell, serializeCsv } from "../lib/csvExport";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.history.replaceState(null, "", "/costs");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState(null, "", "/costs");
  vi.restoreAllMocks();
});

async function renderNode(element: ReactElement) {
  await act(async () => root.render(element));
}

function DateRangeHarness() {
  const { preset, setPreset, customFrom, setCustomFrom, customTo, setCustomTo, customReady } = useDateRange();
  return (
    <div>
      <output data-testid="range-state">{JSON.stringify({ preset, customFrom, customTo, customReady })}</output>
      {(["mtd", "7d", "30d", "ytd", "all", "custom"] as DatePreset[]).map((p) => (
        <button key={p} type="button" data-testid={`preset-${p}`} onClick={() => setPreset(p)}>{p}</button>
      ))}
      <button type="button" data-testid="set-from" onClick={() => setCustomFrom("2026-03-01")}>from</button>
      <button type="button" data-testid="set-to" onClick={() => setCustomTo("2026-03-15")}>to</button>
    </div>
  );
}

describe("UI-R9-T2: useDateRange URL sync", () => {
  it("round-trips presets & custom range while preserving unrelated params", () => {
    const customParams = serializeDateRangeToSearch(
      { preset: "custom", customFrom: "2026-01-01", customTo: "2026-01-31" },
      "?tab=finance&foo=bar",
    );
    expect(customParams.get("tab")).toBe("finance");
    expect(customParams.get("foo")).toBe("bar");
    expect(customParams.get("period")).toBe("custom");
    expect(customParams.get("from")).toBe("2026-01-01");
    expect(customParams.get("to")).toBe("2026-01-31");
    expect(parseDateRangeFromSearch(customParams)).toEqual({
      preset: "custom",
      customFrom: "2026-01-01",
      customTo: "2026-01-31",
    });
    expect(parseDateRangeFromSearch("?period=bogus&from=not-a-date")).toEqual({
      preset: "mtd",
      customFrom: "",
      customTo: "",
    });
  });

  it("hydrates from URL, updates via replaceState, preserves tab, and responds to popstate", async () => {
    window.history.replaceState(null, "", "/costs?tab=providers&period=custom&from=2026-02-01&to=2026-02-15");
    await renderNode(<DateRangeHarness />);
    expect(JSON.parse(host.querySelector("[data-testid='range-state']")!.textContent!)).toEqual({
      preset: "custom",
      customFrom: "2026-02-01",
      customTo: "2026-02-15",
      customReady: true,
    });

    await act(async () => host.querySelector<HTMLButtonElement>("[data-testid='preset-30d']")!.click());
    expect(window.location.search).toBe("?tab=providers&period=30d");

    await act(async () => host.querySelector<HTMLButtonElement>("[data-testid='preset-custom']")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-testid='set-from']")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-testid='set-to']")!.click());
    expect(window.location.search).toBe("?tab=providers&period=custom&from=2026-03-01&to=2026-03-15");

    await act(async () => host.querySelector<HTMLButtonElement>("[data-testid='preset-mtd']")!.click());
    expect(window.location.search).toBe("?tab=providers");

    window.history.replaceState(null, "", "/costs?tab=budgets&period=7d");
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(JSON.parse(host.querySelector("[data-testid='range-state']")!.textContent!).preset).toBe("7d");
    expect(window.location.search).toBe("?tab=budgets&period=7d");
  });
});

describe("UI-R9-T2: BudgetAlertBar thresholds & action", () => {
  it("stays hidden under 80% without overrun or incidents", async () => {
    await renderNode(
      <BudgetAlertBar spendCents={5000} budgetCents={10000} utilizationPercent={50} projectedMonthCents={8000} activeIncidentCount={0} onOpenBudgets={vi.fn()} />,
    );
    expect(host.innerHTML).toBe("");
  });

  it("renders warning at >=80%, projected overrun, critical at >=100%, and open incidents", async () => {
    const onOpen = vi.fn();

    await renderNode(
      <BudgetAlertBar spendCents={8500} budgetCents={10000} utilizationPercent={85} activeIncidentCount={0} onOpenBudgets={onOpen} />,
    );
    const warnBar = host.querySelector("[role='status']")!;
    expect(warnBar.getAttribute("data-alert-reason")).toBe("warning");
    expect(warnBar.className).toContain("tabular-nums");
    await act(async () => host.querySelector("button")!.click());
    expect(onOpen).toHaveBeenCalledTimes(1);

    await renderNode(
      <BudgetAlertBar spendCents={5500} budgetCents={10000} utilizationPercent={55} projectedMonthCents={14500} activeIncidentCount={0} onOpenBudgets={onOpen} />,
    );
    expect(host.querySelector("[role='status']")!.getAttribute("data-alert-reason")).toBe("projected_overrun");

    await renderNode(
      <BudgetAlertBar spendCents={10500} budgetCents={10000} utilizationPercent={105} activeIncidentCount={0} onOpenBudgets={onOpen} />,
    );
    expect(host.querySelector("[role='alert']")!.getAttribute("data-alert-reason")).toBe("breach");

    const incidentState = resolveBudgetAlertState({
      spendCents: 2000, budgetCents: 10000, utilizationPercent: 20, activeIncidentCount: 2, pausedAgentCount: 1,
    });
    expect(incidentState.level).toBe("critical");
    expect(incidentState.reason).toBe("incident");
    expect(incidentState.detail).toContain("2 open budget incidents");
    expect(incidentState.detail).toContain("1 paused agent");
  });
});

describe("UI-R9-T2: Formula-safe RFC 4180 csvExport", () => {
  it("neutralizes all spreadsheet formula triggers and quotes RFC 4180 specials with UTF-8 BOM", () => {
    for (const payload of ["=SUM(A1:A2)", "+cmd|' /C calc'!A0", "-1+1", "@SUM(1+1)", "\t=1+1", "\r=1+1"]) {
      expect(sanitizeCsvCell(payload).startsWith("'")).toBe(true);
    }
    expect(escapeCsvCell('=HYPERLINK("http://x","go")')).toBe('"\'=HYPERLINK(""http://x"",""go"")"');
    expect(escapeCsvCell("a,b\nc")).toBe('"a,b\nc"');

    const csv = serializeCsv(["Name", "Note"], [["=Evil", 'Line1, "quoted"'], ["Safe", 42]]);
    expect(csv.startsWith(UTF8_BOM)).toBe(true);
    expect(csv.slice(1)).toBe('Name,Note\r\n\'=Evil,"Line1, ""quoted"""\r\nSafe,42');
  });

  it("triggers a UTF-8 CSV Blob download and revokes the object URL", () => {
    const createUrl = vi.fn(() => "blob:mock-csv");
    const revokeUrl = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createUrl });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeUrl });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    downloadCsv("costs-overview-mtd", ["Agent", "Cost"], [["Alpha", "12.50"]]);
    expect(createUrl).toHaveBeenCalledTimes(1);
    const blobArg = (createUrl.mock.calls as unknown[][])[0][0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.type).toBe("text/csv;charset=utf-8");
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrl).toHaveBeenCalledWith("blob:mock-csv");
  });
});

describe("UI-R9-T2: Warm Paper token hygiene & Costs wiring", () => {
  it("contains zero cool slate tokens and zero raw hex literals across track files", () => {
    const uiSrc = path.resolve(import.meta.dirname, "..");
    const slatePattern = new RegExp(`\\bsla${"te-"}`);
    const hexPattern = new RegExp(`#${"[0-9a-fA-F]{3,8}"}\\b`);
    for (const rel of ["pages/Costs.tsx", "hooks/useDateRange.ts", "components/costs/BudgetAlertBar.tsx", "lib/csvExport.ts"]) {
      const content = fs.readFileSync(path.join(uiSrc, rel), "utf8");
      expect(content, `${rel} must have 0 cool slate tokens`).not.toMatch(slatePattern);
      expect(content, `${rel} must have 0 raw hex literals`).not.toMatch(hexPattern);
    }
    const costsSrc = fs.readFileSync(path.join(uiSrc, "pages/Costs.tsx"), "utf8");
    expect(costsSrc).toContain("BudgetAlertBar");
    expect(costsSrc).toContain("downloadCsv");
    expect(costsSrc).toContain('params.set("tab", tab)');
  });
});
