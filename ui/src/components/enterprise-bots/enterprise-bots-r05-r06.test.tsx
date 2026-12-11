/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnterpriseBots, type EnterpriseBotsData } from "../../pages/EnterpriseBots";
import { BotDetailPanel } from "./BotDetailPanel";
import { CapabilityMatrix, type BotCapabilityRule } from "./CapabilityMatrix";
import { ATTACH_BOT_DRAFT_KEY, AttachConnectorModal } from "./EnterpriseBotModals";
import { normalizeSnapshot, toCapabilityRules } from "./enterprise-bots-view-types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const UI_SRC = resolve(process.cwd(), process.cwd().endsWith("/ui") ? "src" : "ui/src");
const RAW_HEX_PATTERN = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_PATTERN = /\bslate-[a-z0-9-/[\].]*/g;

let root: Root | null = null;
const host = document.createElement("div");

async function render(ui: ReactElement) {
  if (!root) { document.body.appendChild(host); root = createRoot(host); }
  await act(async () => { root!.render(ui); });
}
async function click(el: Element | null | undefined) {
  expect(el, "click target exists").toBeTruthy();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}
async function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host.remove();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("Bot-10R R05 & R06: Live capability normalization, CapabilityMatrix, drafts, rotate & restore", () => {
  it("normalizes live server object capabilities with zero [object Object] keys and derives highest dataScope", async () => {
    const normalized = normalizeSnapshot({
      bots: [
        {
          id: "b-live", name: "Live Ops Bot", kind: "team", status: "active", callableBy: "team",
          tokenSecretId: "sec-real-123", agentId: "agent-uuid-1", lastPingStatus: "ok",
          capabilities: [
            { capabilityKey: "docs.read", callableBy: "self_only", dataScope: "self", requiresApproval: false },
            { capabilityKey: "deploy.run", callableBy: "company", dataScope: "company", requiresApproval: true },
          ],
        },
        {
          id: "b-legacy", name: "Legacy Fixture Bot", kind: "personal", status: "active",
          callableBy: "self_only", dataScope: "team", capabilities: ["mail.triage"],
        },
      ],
      terminals: [], channels: [], pendingApprovals: [],
    });

    const liveBot = normalized.bots[0];
    expect(liveBot.capabilities).toEqual(["docs.read", "deploy.run"]);
    expect(liveBot.capabilities.join(",")).not.toContain("[object Object]");
    expect(liveBot.dataScope).toBe("company");
    expect(liveBot.tokenSecretId).toBe("sec-real-123");
    expect(liveBot.agentId).toBe("agent-uuid-1");
    expect(toCapabilityRules(liveBot)).toEqual([
      { capabilityKey: "docs.read", callableBy: "self_only", dataScope: "self", requiresApproval: false },
      { capabilityKey: "deploy.run", callableBy: "company", dataScope: "company", requiresApproval: true },
    ]);
    expect(normalized.bots[1].dataScope).toBe("team");

    await render(<BotDetailPanel bot={liveBot} canAdmin={true} busyAction={null} />);
    expect(host.querySelector("[data-security-badge]")?.textContent).toBe("team × company");
    expect(host.querySelector("[data-token-secret]")?.textContent).toBe("sec-real-123");
    expect(host.querySelector("[data-last-ping-status]")?.textContent).toBe("ok");
    expect(host.querySelector("[data-agent-id]")?.textContent).toBe("agent-uuid-1");
    expect(host.textContent).not.toContain("[object Object]");
  });

  it("renders CapabilityMatrix drift warning, dataScope badges, governance summary, and 되돌리기 reset", async () => {
    const rules: BotCapabilityRule[] = [
      { capabilityKey: "web.search", callableBy: "team", dataScope: "team", requiresApproval: false },
      { capabilityKey: "prod.deploy", callableBy: "company", dataScope: "company", requiresApproval: true },
    ];
    await render(<CapabilityMatrix capabilities={rules} botCallableBy="team" canAdmin={true} onSave={vi.fn()} />);

    expect(host.querySelector("[data-governance-summary]")?.textContent).toContain("승인 필요 1건 · 자동 실행 1건");
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Data scope for prod.deploy"]')?.value).toBe("company");
    expect(host.querySelector('[data-callable-drift="prod.deploy"]')).toBeTruthy();
    expect(host.querySelector('[data-callable-drift="web.search"]')).toBeNull();

    await setValue(host.querySelector<HTMLSelectElement>('select[aria-label="Data scope for web.search"]')!, "self");
    expect(host.querySelector('[data-callable-drift="web.search"]')).toBeTruthy();
    expect(host.querySelector("[data-dirty-badge]")?.textContent).toContain("변경 1건");

    const resetBtn = host.querySelector<HTMLButtonElement>("[data-reset-matrix]")!;
    expect(resetBtn.textContent).toContain("되돌리기");
    await click(resetBtn);
    expect(host.querySelector("[data-dirty-badge]")).toBeNull();
    expect(host.querySelector('[data-callable-drift="web.search"]')).toBeNull();
  });

  it("persists AttachConnectorModal draft with agentId, guards dirty close, and clears draft on submit", async () => {
    const onClose = vi.fn();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await render(
      <AttachConnectorModal companyId="co-1" secrets={[]} teams={[]} busy={false} onClose={onClose} onSubmit={onSubmit} onTeamCreated={vi.fn()} />,
    );

    await setValue(host.querySelector<HTMLInputElement>('input[aria-label="봇 이름"]')!, "Draft Bot");
    await setValue(host.querySelector<HTMLInputElement>('input[aria-label="연결 에이전트 ID"]')!, "agent-42");
    expect(window.sessionStorage.getItem(ATTACH_BOT_DRAFT_KEY)).toContain("Draft Bot");
    expect(window.sessionStorage.getItem(ATTACH_BOT_DRAFT_KEY)).toContain("agent-42");

    await click(host.querySelector('button[aria-label="커넥터 연결 대화상자 닫기"]'));
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector("[data-unsaved-confirm]")).toBeTruthy();
    await click(host.querySelector("[data-confirm-discard-close]"));
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => { root?.unmount(); });
    root = null;
    await render(
      <AttachConnectorModal companyId="co-1" secrets={[]} teams={[]} busy={false} onClose={onClose} onSubmit={onSubmit} onTeamCreated={vi.fn()} />,
    );
    expect(host.querySelector<HTMLInputElement>('input[aria-label="봇 이름"]')!.value).toBe("Draft Bot");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="연결 에이전트 ID"]')!.value).toBe("agent-42");

    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ name: "Draft Bot", agentId: "agent-42" }));
    expect(window.sessionStorage.getItem(ATTACH_BOT_DRAFT_KEY)).toBeNull();
  });

  it("wires BotDetailPanel rotate-token (with confirm + one-time banner) and revoked bot restore", async () => {
    const onRotateBotToken = vi.fn().mockResolvedValue({
      bot: { id: "b1", name: "Active Bot", kind: "company", status: "active", callableBy: "company" },
      inboundToken: "pcp_bot_rotated_once_777",
    });
    const onRestoreBot = vi.fn().mockResolvedValue(undefined);
    const data: EnterpriseBotsData = {
      now: "2026-12-10T01:00:00.000Z",
      bots: [
        { id: "b1", name: "Active Bot", kind: "company", status: "active", callableBy: "company", dataScope: "company", capabilities: ["web.search"], ownerName: "Ops" },
        { id: "b2", name: "Revoked Bot", kind: "team", status: "revoked", callableBy: "team", dataScope: "team", capabilities: [], ownerName: "Ops" },
      ],
      terminals: [], channels: [], pendingApprovals: [],
    };

    await render(<EnterpriseBots initialData={data} viewerRole="admin" onRotateBotToken={onRotateBotToken} onRestoreBot={onRestoreBot} />);

    await click(host.querySelector("[data-rotate-token]"));
    expect(host.querySelector("[data-rotate-confirm]")).toBeTruthy();
    expect(onRotateBotToken).not.toHaveBeenCalled();
    await click(host.querySelector("[data-confirm-rotate-token]"));
    expect(onRotateBotToken).toHaveBeenCalledWith("b1");
    expect(host.querySelector("[data-issued-token]")?.textContent).toBe("pcp_bot_rotated_once_777");

    const cards = [...host.querySelectorAll('[data-testid="enterprise-bots-list"] [role="button"]')];
    await click(cards[1]);
    expect(host.querySelector("[data-rotate-token]")).toBeNull();
    await click(host.querySelector("[data-restore-bot]"));
    expect(onRestoreBot).toHaveBeenCalledWith("b2");
  });

  it("enforces Warm Paper token hygiene and R05/R06 line caps across touched modules", () => {
    const caps = [
      { relPath: "api/enterprise-bots-admin.ts", maxLines: 120 },
      { relPath: "api/enterprise-bots.ts", maxLines: 348 },
      { relPath: "components/enterprise-bots/CapabilityMatrix.tsx", maxLines: 294 },
      { relPath: "components/enterprise-bots/BotDetailPanel.tsx", maxLines: 250 },
      { relPath: "components/enterprise-bots/EnterpriseBotModals.tsx", maxLines: 285 },
      { relPath: "components/enterprise-bots/enterprise-bots-view-types.ts", maxLines: 160 },
      { relPath: "pages/EnterpriseBots.tsx", maxLines: 450 },
    ];
    for (const { relPath, maxLines } of caps) {
      const src = readFileSync(resolve(UI_SRC, relPath), "utf8");
      const lines = src.split("\n").length - (src.endsWith("\n") ? 1 : 0);
      expect(src.match(RAW_HEX_PATTERN) ?? [], `${relPath} raw hex`).toEqual([]);
      expect(src.match(SLATE_CLASS_PATTERN) ?? [], `${relPath} slate-*`).toEqual([]);
      expect(lines, `${relPath} lines`).toBeLessThanOrEqual(maxLines);
    }
  });
});
