/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnterpriseBots, type EnterpriseBotsData } from "../../pages/EnterpriseBots";
import { ApprovalQueueDrawer, canDecideOwnerApproval, type ApprovalQueueItem } from "./ApprovalQueueDrawer";
import { BotAuditDrilldownBar, EnterpriseTabErrorBoundary, buildSafeAuditExport } from "./BotAuditAndTelemetryBar";
import { BotDetailPanel } from "./BotDetailPanel";
import { CapabilityMatrix } from "./CapabilityMatrix";
import { ChannelInvokePreview, type ChannelAuditEntry } from "./ChannelInvokePreview";
import { AttachConnectorModal, RegisterTerminalModal } from "./EnterpriseBotModals";
import { TerminalDetailPanel, WORKER_NODE_EXEC_OWNER_ONLY_REASON, canExecTerminal } from "./TerminalDetailPanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
async function setVal(el: HTMLInputElement | HTMLSelectElement, value: string) {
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
  document.body.innerHTML = "";
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

const SAMPLE_DATA: EnterpriseBotsData = {
  now: "2026-12-10T01:00:00.000Z",
  bots: [
    { id: "b1", name: "Platform Bot", kind: "team", status: "active", callableBy: "team", dataScope: "team", capabilities: ["web.search"], ownerName: "Platform", lastPingStatus: "ok", lastPingLatencyMs: 42 },
    { id: "b2", name: "Sales Bot", kind: "team", status: "active", callableBy: "team", dataScope: "team", capabilities: [], ownerName: "Sales" },
  ],
  terminals: [
    { id: "t1", name: "worker-platform-1", kind: "worker_node", status: "online", ownerId: "u-ops", ownerName: "Platform", lastHeartbeatAt: "2026-12-10T00:59:50.000Z" },
  ],
  channels: [{ id: "c1", name: "ops", members: ["Maya", "Platform Bot"] }],
  pendingApprovals: [],
};

describe("Bot-10R Track B R07–R10: RBAC, Approvals, Telemetry/Audit, and A11y", () => {
  it("matches ApprovalQueueDrawer by toOwnerUserId first (blocking same-name impostors) and forwards note", async () => {
    const withId: ApprovalQueueItem = {
      id: "pa-id", channelId: "c1", botId: "b1", botName: "Inbox Bot", fromUserName: "Dev",
      toTerminalId: "t1", toTerminalName: "maya-mac", toOwnerName: "Maya", toOwnerUserId: "u-maya",
      capabilityKey: "mail.triage", action: "triage", requestedAt: "2026-12-10T00:58:00.000Z",
    };
    const legacyNoId: ApprovalQueueItem = { ...withId, id: "pa-legacy", toOwnerUserId: undefined };

    expect(canDecideOwnerApproval(withId, { canAdmin: false, viewerId: "u-impostor", viewerName: "Maya" })).toBe(false);
    expect(canDecideOwnerApproval(withId, { canAdmin: false, viewerId: "u-maya", viewerName: "Other" })).toBe(true);
    expect(canDecideOwnerApproval(legacyNoId, { canAdmin: false, viewerId: "u-any", viewerName: "Maya" })).toBe(true);

    const onDecision = vi.fn();
    await render(
      <ApprovalQueueDrawer open approvals={[withId]} canAdmin={false} viewerId="u-impostor" viewerName="Maya" now={Date.parse("2026-12-10T01:00:00.000Z")} onClose={vi.fn()} onDecision={onDecision} />,
    );
    expect(host.querySelector("[data-permission-locked]")).toBeTruthy();

    await render(
      <ApprovalQueueDrawer open approvals={[withId]} canAdmin={false} viewerId="u-maya" viewerName="Other" now={Date.parse("2026-12-10T01:00:00.000Z")} onClose={vi.fn()} onDecision={onDecision} />,
    );
    expect(host.querySelector("[data-permission-locked]")).toBeNull();
    await setVal(host.querySelector<HTMLInputElement>("input")!, "approved via id check");
    await click([...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Approve")));
    expect(onDecision).toHaveBeenCalledWith("pa-id", "approve", "approved via id check");
  });

  it("renders 승인 대기열 열기 in ChannelInvokePreview on requires_approval and invokes onOpenApprovals", async () => {
    const onOpenApprovals = vi.fn();
    await render(
      <ChannelInvokePreview
        channelId="c1"
        bots={[{ id: "b1", name: "Platform Bot", kind: "team", capabilities: ["web.search"] }]}
        initialResult={{ outcome: "requires_approval", reasonCode: "202_owner_approval_required", summary: "Owner approval required" }}
        onOpenApprovals={onOpenApprovals}
      />,
    );
    const openBtn = host.querySelector<HTMLButtonElement>("[data-open-approvals]");
    expect(openBtn?.textContent).toContain("승인 대기열 열기");
    await click(openBtn);
    expect(onOpenApprovals).toHaveBeenCalledTimes(1);
  });

  it("blocks worker_node Exec for non-owner admin, allows owner, and shows team badge", async () => {
    const term = { ...SAMPLE_DATA.terminals[0], teamId: "team-1" };
    expect(canExecTerminal(term, "u-admin", "admin")).toEqual({ enabled: false, reason: WORKER_NODE_EXEC_OWNER_ONLY_REASON });
    expect(canExecTerminal(term, "u-owner", "owner")).toEqual({ enabled: true, reason: null });

    await render(
      <TerminalDetailPanel terminal={term} teams={[{ id: "team-1", name: "Platform" }]} viewerId="u-admin" viewerRole="admin" now={Date.parse("2026-12-10T01:00:00.000Z")} busyAction={null} />,
    );
    expect(host.querySelector("[data-team-badge]")?.textContent).toContain("Platform");
    const execBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Exec"))!;
    expect(execBtn.hasAttribute("disabled")).toBe(true);
    expect(host.querySelector('[role="note"]')?.textContent).toContain(WORKER_NODE_EXEC_OWNER_ONLY_REASON);

    await render(
      <TerminalDetailPanel terminal={term} teams={[{ id: "team-1", name: "Platform" }]} viewerId="u-owner" viewerRole="owner" now={Date.parse("2026-12-10T01:00:00.000Z")} busyAction={null} />,
    );
    expect([...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Exec"))!.hasAttribute("disabled")).toBe(false);
    expect(host.querySelector('[role="note"]')).toBeNull();
  });

  it("filters by team, confirms admin deleteTeam, and retries failed team loads in RegisterTerminalModal", async () => {
    const onDeleteTeam = vi.fn().mockResolvedValue(undefined);
    const onRetryTeams = vi.fn();
    await render(
      <EnterpriseBots
        initialData={SAMPLE_DATA}
        viewerRole="admin"
        teams={[{ id: "team-1", name: "Platform" }, { id: "team-2", name: "Sales" }]}
        onDeleteTeam={onDeleteTeam}
        onRetryTeams={onRetryTeams}
      />,
    );
    await click(host.querySelector('[data-team-filter="team-1"]'));
    expect(host.querySelectorAll('[data-testid="enterprise-bots-list"] button[data-selected], [data-testid="enterprise-bots-list"] button[role="button"]').length).toBe(1);
    await click(host.querySelector('[data-delete-team="team-1"]'));
    expect(onDeleteTeam).not.toHaveBeenCalled();
    await click(host.querySelector("[data-confirm-delete-team]"));
    expect(onDeleteTeam).toHaveBeenCalledWith("team-1");

    await render(<RegisterTerminalModal busy={false} companyId="c1" teams={[]} teamsLoadError="timeout" onClose={vi.fn()} onSubmit={vi.fn()} onTeamCreated={vi.fn()} onRetryTeams={onRetryTeams} />);
    await setVal(host.querySelector<HTMLSelectElement>('select[aria-label="Terminal Kind"]')!, "worker_node");
    await click(host.querySelector("[data-retry-teams]"));
    expect(onRetryTeams).toHaveBeenCalledTimes(1);
  });

  it("filters audit bar, exports allowlisted secret-free JSON, shows honest usage badge, and recovers from ErrorBoundary crash", async () => {
    const entries: (ChannelAuditEntry & { rawToken?: string })[] = [
      { id: "a1", timestamp: "2026-12-10T00:59:00.000Z", actor: "Maya", action: "bot.ping Platform Bot", outcome: "ok", detail: "token pcp_bot_secret_abc123 ok", rawToken: "pcp_bot_leaked" },
      { id: "a2", timestamp: "2026-12-10T00:59:30.000Z", actor: "Ops", action: "terminal.stop worker-platform-1", outcome: "allowed", detail: "stopped" },
    ];
    expect(buildSafeAuditExport(entries)[0]).not.toHaveProperty("rawToken");
    expect(buildSafeAuditExport(entries)[0].detail).not.toContain("pcp_bot_secret_abc123");

    const onExport = vi.fn();
    await render(<BotAuditDrilldownBar entries={entries} bots={SAMPLE_DATA.bots} terminals={SAMPLE_DATA.terminals} onExport={onExport} />);
    expect(host.querySelector("[data-usage-pending]")?.textContent).toContain("사용량/비용 집계 준비 중");
    await setVal(host.querySelector<HTMLSelectElement>("[data-audit-target-filter]")!, "bot:b1");
    expect(host.querySelector("[data-audit-filtered-count]")?.textContent).toContain("1건");
    await click(host.querySelector("[data-audit-export]"));
    const exported = onExport.mock.calls[0]?.[0] as string;
    expect(exported).toContain("Platform Bot");
    expect(exported).not.toContain("pcp_bot_secret_abc123");
    expect(exported).not.toContain("pcp_bot_leaked");

    let shouldThrow = true;
    const Boom = () => { if (shouldThrow) throw new Error("render boom"); return <div data-recovered>recovered</div>; };
    const spyErr = vi.spyOn(console, "error").mockImplementation(() => {});
    await render(<EnterpriseTabErrorBoundary resetKey="bots"><Boom /></EnterpriseTabErrorBoundary>);
    expect(host.querySelector('[data-testid="enterprise-tab-error-boundary"]')?.textContent).toContain("render boom");
    shouldThrow = false;
    await click(host.querySelector("[data-error-boundary-retry]"));
    expect(host.querySelector("[data-recovered]")?.textContent).toBe("recovered");
    spyErr.mockRestore();
  });

  it("closes modals on Escape with focus restoration, labels client RTT honestly, and renders list cards as native buttons", async () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Open";
    document.body.appendChild(trigger);
    trigger.focus();

    const onClose = vi.fn();
    await render(<AttachConnectorModal companyId="c1" secrets={[]} teams={[]} busy={false} onClose={onClose} onSubmit={vi.fn()} onTeamCreated={vi.fn()} />);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    await render(<BotDetailPanel bot={SAMPLE_DATA.bots[0]} canAdmin={true} busyAction={null} pingResult={{ ok: true, status: 200, latencyMs: 35 }} />);
    expect(document.activeElement).toBe(trigger);
    expect(host.querySelector("[data-ping-rtt-label]")?.textContent).toContain("클라이언트 왕복 측정");

    await render(<EnterpriseBots initialData={SAMPLE_DATA} />);
    const cardEls = [...host.querySelectorAll('[data-testid="enterprise-bots-list"] [role="button"]')];
    expect(cardEls.length).toBeGreaterThan(0);
    expect(cardEls.every((el) => el.tagName === "BUTTON" && el.getAttribute("type") === "button")).toBe(true);
  });

  it("contains CapabilityMatrix 2-line ledger rows inside relative overflow-x-auto scroll wrapper (390px mobile overflow guard)", async () => {
    await render(
      <CapabilityMatrix
        capabilities={[{ capabilityKey: "web.search", callableBy: "team", dataScope: "team", requiresApproval: false }]}
        botCallableBy="team"
        canAdmin={true}
        onSave={vi.fn()}
      />,
    );
    expect(host.querySelector("table")).toBeNull();
    const scrollWrapper = host.querySelector("[data-capability-scroll]");
    expect(scrollWrapper).toBeTruthy();
    expect(scrollWrapper!.classList.contains("relative")).toBe(true);
    expect(scrollWrapper!.classList.contains("overflow-x-auto")).toBe(true);
    const row = scrollWrapper!.querySelector('[data-capability-row="web.search"]');
    expect(row).toBeTruthy();
    expect(row!.querySelector('button[aria-label="Remove web.search"]')).toBeTruthy();
    expect(row!.textContent).toContain("웹 검색");
    expect(row!.textContent).not.toMatch(/\b(self_only|req|auto)\b/);
  });
});
