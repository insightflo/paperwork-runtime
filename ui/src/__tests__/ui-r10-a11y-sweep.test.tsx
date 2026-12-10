/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Activity } from "lucide-react";
import { MemoryRouter } from "@/lib/router";
import { MetricCard } from "../components/MetricCard";
import { StepEditor } from "../pages/workflows/step-editor";
import { emptyStep, type StepDraft } from "../pages/workflows/step-draft";
import { GraphDetailsDialog } from "../pages/workflows/graph-editor/GraphDetailsDialog";
import { WorkflowRestoreDialog } from "../pages/workflows/workflow-restore-dialog";

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "co-1", selectedCompany: { issuePrefix: "PAP" } }),
}));
vi.mock("../pages/workflows/workflow-page-api.js", () => ({ apiBaseUrl: () => "http://localhost:3100" }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const UI_SRC = resolve(process.cwd(), process.cwd().endsWith("/ui") ? "src" : "ui/src");
const RAW_HEX_PATTERN = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_PATTERN = /\bslate-[a-z0-9-/[\].]*/g;
const CLICKABLE_NON_BUTTON_PATTERN = /<(?:div|span)\b[^>]*\bonClick=/g;
const SAMPLE_STEP: StepDraft = { ...emptyStep(), id: "gather", title: "Collect telemetry" };
const SAMPLE_WORKFLOW = { id: "wf-1", name: "Nightly Audit", description: "", status: "archived" as const, steps: [] };
const realFetch = globalThis.fetch;

let host: HTMLDivElement;
let root: Root;

async function mount(node: ReactNode) {
  await act(async () => { root.render(node); });
}

function createTrigger(label: string): HTMLButtonElement {
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.textContent = label;
  document.body.appendChild(trigger);
  trigger.focus();
  return trigger;
}

describe("UI Round 10 Track 4: semantic controls, keyboard dialogs & WCAG AA sweep", () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn(async () => ({ ok: false, json: async () => [] }) as unknown as Response);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    document.body.innerHTML = "";
    document.body.style.overflow = "";
    globalThis.fetch = realFetch;
  });

  it("renders StepEditor cards with semantic header buttons, focus-visible rings, and selection state", async () => {
    await mount(<StepEditor steps={[SAMPLE_STEP]} onChange={vi.fn()} availableTools={[]} availableToolGrants={[]} />);
    const selectBtn = host.querySelector<HTMLButtonElement>('button[type="button"][aria-pressed]');
    expect(selectBtn).not.toBeNull();
    expect(selectBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(selectBtn!.getAttribute("aria-expanded")).toBe("false");
    expect(selectBtn!.className).toContain("focus-visible:ring-2");

    await act(async () => { selectBtn!.click(); });
    expect(selectBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).toContain("insert after step 1");

    const expandBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Expand");
    expect(expandBtn?.className).toContain("focus-visible:ring-2");
    await act(async () => { expandBtn!.click(); });
    const expandedBtn = host.querySelector<HTMLButtonElement>('button[type="button"][aria-pressed][aria-expanded="true"]');
    expect(expandedBtn).not.toBeNull();
    expect(expandedBtn!.className).toContain("focus-visible:ring-2");
  });

  it("enforces ARIA, semantic backdrop, Tab containment, IME-safe Escape, and focus restore on GraphDetailsDialog", async () => {
    const trigger = createTrigger("Open details");
    const onClose = vi.fn();
    await mount(
      <GraphDetailsDialog steps={[SAMPLE_STEP]} selectedStep={SAMPLE_STEP} selectedEdge={undefined} graphError="" onClose={onClose}>
        <button type="button">Inner action</button>
      </GraphDetailsDialog>,
    );

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent).toContain("Collect telemetry");
    const backdrop = host.querySelector<HTMLElement>('[data-graph-details-backdrop="true"]')!;
    expect(backdrop.tagName).toBe("BUTTON");
    expect(backdrop.getAttribute("type")).toBe("button");

    const focusables = [...dialog.querySelectorAll<HTMLElement>("button")];
    focusables.at(-1)!.focus();
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(focusables[0]);
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(focusables.at(-1));

    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true })); });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);

    await mount(null);
    expect(document.activeElement).toBe(trigger);
  });

  it("enforces ARIA, Tab containment, IME-safe Escape, and focus restore on WorkflowRestoreDialog", async () => {
    const trigger = createTrigger("Restore trigger");
    const onCancel = vi.fn();
    await mount(<WorkflowRestoreDialog workflow={SAMPLE_WORKFLOW} onCancel={onCancel} onConfirm={vi.fn()} />);

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent).toContain("Restore archived workflow");
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Cancel", "Restore as reusable", "Restore as manual"]);
    for (const button of buttons) expect(button.className).toContain("focus-visible:ring-2");

    buttons.at(-1)!.focus();
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(buttons[0]);
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(buttons.at(-1));

    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true })); });
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onCancel).toHaveBeenCalledTimes(1);

    await mount(null);
    expect(document.activeElement).toBe(trigger);
  });

  it("renders MetricCard as a semantic button or link with focus-visible ring and tabular-nums", async () => {
    const onClick = vi.fn();
    await mount(<MetricCard icon={Activity} value={128} label="Active runs" onClick={onClick} />);
    const btn = host.firstElementChild as HTMLButtonElement;
    expect(btn.tagName).toBe("BUTTON");
    expect(btn.getAttribute("type")).toBe("button");
    expect(btn.className).toContain("focus-visible:outline-none");
    expect(btn.className).toContain("focus-visible:ring-2");
    expect(btn.className).toContain("focus-visible:ring-ring");
    expect(btn.innerHTML).toContain("tabular-nums");
    await act(async () => { btn.click(); });
    expect(onClick).toHaveBeenCalledTimes(1);

    await mount(<MemoryRouter><MetricCard icon={Activity} value={9} label="Queued" to="/workflows" /></MemoryRouter>);
    const link = host.querySelector<HTMLAnchorElement>("a")!;
    expect(link.getAttribute("href")).toContain("/workflows");
    expect(link.className).toContain("focus-visible:ring-2");
    expect(link.innerHTML).toContain("tabular-nums");
  });

  it("keeps all target files (including EnterpriseBots & extracted panels) free of raw hex, slate-* classes, clickable divs, and within line caps", () => {
    const targets = [
      { relPath: "pages/workflows/step-editor.tsx", maxLines: 707 },
      { relPath: "pages/workflows/graph-editor/GraphDetailsDialog.tsx", maxLines: 144 },
      { relPath: "pages/workflows/workflow-restore-dialog.tsx", maxLines: 124 },
      { relPath: "components/MetricCard.tsx", maxLines: 89 },
      { relPath: "pages/EnterpriseBots.tsx", maxLines: 450 },
      { relPath: "components/enterprise-bots/BotDetailPanel.tsx", maxLines: 250 },
      { relPath: "components/enterprise-bots/TerminalDetailPanel.tsx", maxLines: 185 },
      { relPath: "components/enterprise-bots/ChannelDetailPanel.tsx", maxLines: 150 },
      { relPath: "components/enterprise-bots/EnterpriseBotModals.tsx", maxLines: 285 },
      { relPath: "components/enterprise-bots/BotAuditAndTelemetryBar.tsx", maxLines: 195 },
    ];
    for (const { relPath, maxLines } of targets) {
      const source = readFileSync(resolve(UI_SRC, relPath), "utf8");
      const lines = source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
      expect(source.match(RAW_HEX_PATTERN) ?? [], `${relPath} raw hex`).toEqual([]);
      expect(source.match(SLATE_CLASS_PATTERN) ?? [], `${relPath} slate-*`).toEqual([]);
      expect(source.match(CLICKABLE_NON_BUTTON_PATTERN) ?? [], `${relPath} clickable div/span`).toEqual([]);
      expect(lines, `${relPath} line cap`).toBeLessThanOrEqual(maxLines);
    }
  });
});
