/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnterpriseBots, type EnterpriseBotsData } from "../../pages/EnterpriseBots";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const UI_SRC = resolve(process.cwd(), process.cwd().endsWith("/ui") ? "src" : "ui/src");
const RAW_HEX_PATTERN = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_PATTERN = /\bslate-[a-z0-9-/[\].]*/g;

const DATA: EnterpriseBotsData = {
  now: "2026-11-26T01:00:00.000Z",
  bots: [
    { id: "b1", name: "Research Copilot", kind: "company", status: "active", callableBy: "company", dataScope: "company", capabilities: ["web.search"], ownerName: "Ops" },
    { id: "b2", name: "Standup Scribe", kind: "team", status: "active", callableBy: "team", dataScope: "team", capabilities: ["meetings.transcribe"], ownerName: "Platform" },
  ],
  terminals: [
    { id: "t1", name: "maya-macbook", kind: "personal_terminal", status: "online", ownerId: "u-maya", ownerName: "Maya", lastHeartbeatAt: "2026-11-26T00:59:48.000Z" },
    { id: "t2", name: "build-node-01", kind: "worker_node", status: "online", ownerId: "u-ops", ownerName: "Ops", lastHeartbeatAt: "2026-11-26T00:59:30.000Z" },
  ],
  channels: [{ id: "c1", name: "eng-alerts", members: ["Maya", "Dev"] }],
  pendingApprovals: [],
};

let root: Root | null = null;
const host = document.createElement("div");

async function render(ui: ReactElement) {
  if (!root) {
    document.body.appendChild(host);
    root = createRoot(host);
  }
  await act(async () => { root!.render(ui); });
}

async function click(el: Element | null | undefined) {
  expect(el, "click target exists").toBeTruthy();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host.remove();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("Bot-10R R02: EnterpriseBots URL ?tab=&id= deep-link, testids, and token hygiene", () => {
  it("selects the bot specified by ?tab=bots&id=b2 on initial mount", async () => {
    window.history.replaceState(null, "", "/bots?tab=bots&id=b2");
    await render(<EnterpriseBots initialData={DATA} />);

    const detail = host.querySelector('[data-testid="enterprise-bot-detail"]');
    expect(detail).toBeTruthy();
    expect(detail!.querySelector("h2")?.textContent).toBe("Standup Scribe");
    const cards = [...host.querySelectorAll('[data-testid="enterprise-bots-list"] [role="button"]')];
    expect(cards[1].getAttribute("data-selected")).toBe("true");
  });

  it("selects the terminal specified by ?tab=terminals&id=t2 on initial mount", async () => {
    window.history.replaceState(null, "", "/bots?tab=terminals&id=t2");
    await render(<EnterpriseBots initialData={DATA} />);

    const detail = host.querySelector('[data-testid="enterprise-terminal-detail"]');
    expect(detail).toBeTruthy();
    expect(detail!.querySelector("h2")?.textContent).toBe("build-node-01");
  });

  it("updates ?tab=&id= when clicking an item while preserving unrelated params/hash and syncs on popstate", async () => {
    window.history.replaceState(null, "", "/bots?view=compact#panel");
    await render(<EnterpriseBots initialData={DATA} />);

    const cards = [...host.querySelectorAll('[data-testid="enterprise-bots-list"] [role="button"]')];
    await click(cards[1]);
    expect(window.location.search).toBe("?view=compact&tab=bots&id=b2");
    expect(window.location.hash).toBe("#panel");

    window.history.replaceState(null, "", "/bots?view=compact&tab=terminals&id=t2#panel");
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(host.querySelector('[data-testid="enterprise-terminal-detail"] h2')?.textContent).toBe("build-node-01");
  });

  it("renders stable R02 data-testid anchors across shell, detail panels, and modals", async () => {
    await render(<EnterpriseBots initialData={DATA} />);
    expect(host.querySelector('[data-testid="enterprise-bots-page"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="enterprise-bots-tabs"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="enterprise-bots-list"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="enterprise-bot-detail"]')).toBeTruthy();

    await click(host.querySelector('button[data-tab="terminals"]'));
    expect(host.querySelector('[data-testid="enterprise-terminal-detail"]')).toBeTruthy();

    await click(host.querySelector('button[data-tab="channels"]'));
    expect(host.querySelector('[data-testid="enterprise-channel-detail"]')).toBeTruthy();

    const attachBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("커넥터 연결"));
    await click(attachBtn);
    expect(host.querySelector('[data-testid="attach-connector-modal"]')).toBeTruthy();
    await click(host.querySelector('button[aria-label="커넥터 연결 대화상자 닫기"]'));

    const registerBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("터미널 등록"));
    await click(registerBtn);
    expect(host.querySelector('[data-testid="register-terminal-modal"]')).toBeTruthy();
  });

  it("keeps EnterpriseBots.tsx and all 5 extracted R02 modules free of raw hex, slate-*, and within line caps", () => {
    const targets = [
      { relPath: "pages/EnterpriseBots.tsx", maxLines: 450 },
      { relPath: "components/enterprise-bots/enterprise-bots-view-types.ts", maxLines: 160 },
      { relPath: "components/enterprise-bots/BotDetailPanel.tsx", maxLines: 250 },
      { relPath: "components/enterprise-bots/TerminalDetailPanel.tsx", maxLines: 230 },
      { relPath: "components/enterprise-bots/ChannelDetailPanel.tsx", maxLines: 230 },
      { relPath: "components/enterprise-bots/EnterpriseBotModals.tsx", maxLines: 285 },
    ];
    for (const { relPath, maxLines } of targets) {
      const source = readFileSync(resolve(UI_SRC, relPath), "utf8");
      const lines = source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
      expect(source.match(RAW_HEX_PATTERN) ?? [], `${relPath} raw hex`).toEqual([]);
      expect(source.match(SLATE_CLASS_PATTERN) ?? [], `${relPath} slate-*`).toEqual([]);
      expect(lines, `${relPath} line cap`).toBeLessThanOrEqual(maxLines);
    }
  });
});
