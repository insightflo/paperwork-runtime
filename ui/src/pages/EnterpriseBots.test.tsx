/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EnterpriseBots, EXEC_OWNER_ONLY_REASON, execPolicy, type EnterpriseBotsData } from "./EnterpriseBots";
import { enterpriseBotsApi } from "../api/enterprise-bots";
import { endpointBotsApi } from "../api/endpointBots";
import { channelApi } from "../api/channel";
import { secretsApi } from "../api/secrets";
import { queryKeys } from "../lib/queryKeys";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../context/CompanyContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context/CompanyContext")>()),
  useCompany: () => ({ selectedCompanyId: "company-1", canWrite: true, currentRole: "admin" }),
}));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));

const DATA: EnterpriseBotsData = {
  now: "2026-11-26T01:00:00.000Z",
  bots: [
    { id: "b1", name: "Research Copilot", kind: "company", status: "active", callableBy: "company", dataScope: "company", capabilities: ["web.search"], ownerName: "Ops" },
    { id: "b2", name: "Standup Scribe", kind: "team", status: "active", callableBy: "team", dataScope: "team", capabilities: [], ownerName: "Platform" },
    { id: "b3", name: "Inbox Triage", kind: "personal", status: "paused", callableBy: "owner", dataScope: "self", capabilities: [], ownerName: "Maya" },
  ],
  terminals: [
    { id: "t1", name: "maya-macbook", kind: "personal_terminal", status: "online", ownerId: "u-maya", ownerName: "Maya", lastHeartbeatAt: "2026-11-26T00:59:48.000Z" },
    { id: "t2", name: "build-node-01", kind: "worker_node", status: "online", ownerId: "u-ops", ownerName: "Ops", lastHeartbeatAt: "2026-11-26T00:59:30.000Z" },
  ],
  channels: [{ id: "c1", name: "eng-alerts", members: ["Maya", "Dev", "Ops"] }],
  pendingApprovals: [
    { id: "pa1", channelId: "c1", botId: "b3", botName: "Inbox Triage", fromUserName: "Dev", toTerminalId: "t1", toTerminalName: "maya-macbook", toOwnerName: "Maya", action: "run mail.triage on owner terminal", requestedAt: "2026-11-26T00:58:10.000Z" },
  ],
};

let root: Root | null = null;
const container = document.createElement("div");

async function render(ui: ReactElement) {
  if (!root) { document.body.appendChild(container); root = createRoot(container); }
  await act(async () => { root!.render(ui); });
}
async function flush() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function renderShell(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  await flush();
}
const EMPTY_ENDPOINT_AUDIT = { items: [], stats: { total: 0, enqueued: 0, completed: 0, failed: 0, denied: 0 } };
function mockEndpointApis() {
  vi.spyOn(endpointBotsApi, "list").mockResolvedValue([]);
  vi.spyOn(endpointBotsApi, "listAudit").mockResolvedValue(EMPTY_ENDPOINT_AUDIT);
}
function mockChannelApis() {
  vi.spyOn(channelApi, "getConfig").mockResolvedValue(null);
  vi.spyOn(secretsApi, "list").mockResolvedValue([]);
}
async function click(el: Element | null | undefined) {
  expect(el, "click target exists").toBeTruthy();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}
const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(name));
const tabButton = (key: string) => container.querySelector<HTMLButtonElement>(`button[data-tab="${key}"]`);
const detail = () => container.querySelector('section[aria-label$="detail"]')!;

async function setControlValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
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
  container.remove();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("EnterpriseBots cockpit", () => {
  it("renders the 1-row telemetry strip and 2-axis callableBy × dataScope badges on the Bots tab", async () => {
    await render(<EnterpriseBots initialData={DATA} />);
    const strip = container.querySelector('[aria-label="Enterprise bot telemetry"]')!;
    expect(strip.textContent).toContain("활성 봇");
    expect(strip.textContent).toContain("온라인 노드");
    expect(strip.textContent).toContain("공유 채널");
    expect(strip.textContent).toContain("승인 대기");
    expect([...strip.querySelectorAll("b")].map((b) => b.textContent)).toEqual(["2", "2", "1", "1"]);
    expect(tabButton("bots")?.getAttribute("aria-pressed")).toBe("true");
    expect(tabButton("bots")?.textContent).toContain("커넥터 · 권한");
    const badges = [...container.querySelectorAll('[role="button"] [data-security-badge]')].map((b) => b.textContent);
    expect(badges).toEqual(["company × company", "team × team", "owner × self"]);
    expect(detail().querySelector("[data-security-badge]")?.textContent).toBe("company × company");
    expect(detail().textContent).toContain("Research Copilot");
    expect(detail().textContent).toContain("web.search");
  });

  it("switches tabs through the segmented toolbar and shows the matching detail pane", async () => {
    await render(<EnterpriseBots initialData={DATA} />);
    await click(tabButton("terminals"));
    expect(tabButton("terminals")?.getAttribute("aria-pressed")).toBe("true");
    expect(tabButton("bots")?.getAttribute("aria-pressed")).toBe("false");
    expect(tabButton("terminals")?.textContent).toContain("런타임 노드");
    expect(detail().getAttribute("aria-label")).toBe("런타임 노드 detail");
    expect(container.textContent).toContain("maya-macbook");
    expect(container.textContent).toContain("12s ago");
    await click(tabButton("channels"));
    expect(tabButton("channels")?.textContent).toContain("채널 · 멘션");
    expect(detail().getAttribute("aria-label")).toBe("채널 · 멘션 detail");
    expect(container.textContent).toContain("eng-alerts");
    expect(container.querySelector("[data-security-badge]")).toBeNull();
  });

  it("hides the empty channels tab, falls back to bots, and disables its strip navigation", async () => {
    await render(<EnterpriseBots initialData={DATA} />);
    await click(tabButton("channels"));
    expect(detail().getAttribute("aria-label")).toBe("채널 · 멘션 detail");

    await render(<EnterpriseBots initialData={{ ...DATA, channels: [] }} />);
    expect(tabButton("channels")).toBeNull();
    expect(tabButton("bots")?.getAttribute("aria-pressed")).toBe("true");
    expect(detail().getAttribute("aria-label")).toBe("커넥터 · 권한 detail");
    expect(detail().querySelector("[data-channel-invoke-preview]")).toBeNull();
    const sharedCell = [...container.querySelectorAll<HTMLButtonElement>(".cockpit-strip .cockpit-cell")].find((c) => c.textContent?.includes("공유 채널"))!;
    expect(sharedCell.hasAttribute("disabled")).toBe(true);
    await click(sharedCell);
    expect(tabButton("bots")?.getAttribute("aria-pressed")).toBe("true");
    expect(detail().getAttribute("aria-label")).toBe("커넥터 · 권한 detail");

    await render(<EnterpriseBots initialData={DATA} />);
    expect(tabButton("channels")).toBeTruthy();
  });

  it("disables Exec for a non-owner admin on a personal_terminal but keeps Stop and Revoke enabled", async () => {
    await render(<EnterpriseBots initialData={DATA} viewerId="u-admin" viewerRole="admin" />);
    await click(tabButton("terminals"));
    await click(container.querySelector('[data-selected]'));
    const exec = button("Exec")!;
    expect(exec.hasAttribute("disabled")).toBe(true);
    expect(exec.getAttribute("title")).toBe(EXEC_OWNER_ONLY_REASON);
    expect(exec.textContent).toContain("Exec");
    expect(button("Stop")!.hasAttribute("disabled")).toBe(false); expect(button("Revoke")!.hasAttribute("disabled")).toBe(false);
    expect(detail().querySelector('[role="note"]')?.textContent).toContain("owner-only");
    // Owner of the personal terminal and shared worker nodes still execute.
    expect(execPolicy(DATA.terminals[0], "u-maya").enabled).toBe(true);
    expect(execPolicy(DATA.terminals[1], "u-admin")).toEqual({ enabled: true, reason: null });
  });

  it("blocks Exec on worker nodes for non-owner admins and allows owners", async () => {
    await render(<EnterpriseBots initialData={DATA} viewerId="u-admin" viewerRole="admin" />);
    await click(tabButton("terminals"));
    const rows = [...container.querySelectorAll('[role="button"]')];
    await click(rows[1]);
    expect(rows[1].getAttribute("data-selected")).toBe("true");
    expect(button("Exec")!.hasAttribute("disabled")).toBe(true); expect(detail().querySelector('[role="note"]')?.textContent).toContain("소유자만 가능합니다");
    await render(<EnterpriseBots initialData={DATA} viewerId="u-owner" viewerRole="owner" />);
    expect(button("Exec")!.hasAttribute("disabled")).toBe(false); expect(detail().querySelector('[role="note"]')).toBeNull();
  });

  it("lists channel members and the pending owner-approval queue for cross-user invocations", async () => {
    const onApprovalDecision = vi.fn();
    await render(<EnterpriseBots initialData={DATA} onApprovalDecision={onApprovalDecision} />);
    await click(tabButton("channels"));
    const pending = container.querySelector("[data-pending-approval='pa1']")!;
    expect(pending.textContent).toContain("Inbox Triage");
    expect(pending.textContent).toContain("Dev");
    expect(pending.textContent).toContain("maya-macbook (Maya)");
    for (const m of ["Maya", "Dev", "Ops"]) expect(detail().textContent).toContain(m);
    await click(button("Approve"));
    expect(onApprovalDecision).toHaveBeenCalledWith("pa1", "approve");
  });

  it("falls back to demo data when nothing is injected and to actionable Korean empty states for empty data", async () => {
    await render(<EnterpriseBots />);
    expect(container.textContent).toContain("Research Copilot");
    expect(button("터미널 등록")).toBeTruthy();
    const empty: EnterpriseBotsData = { bots: [], terminals: [], channels: [], pendingApprovals: [] };
    await render(<EnterpriseBots initialData={empty} />);
    expect(container.textContent).toContain("첫 팀 봇 만들기");
    expect(container.textContent).toContain("리서치 봇");
    expect(container.textContent).toContain("배포 승인 봇");
    expect(container.textContent).toContain("고객 응답 봇");
    expect(container.textContent).not.toContain("No bots registered.");
    expect(detail().textContent).toContain("봇을 선택하면");
  });

  it("uses Combo 1 Tactile Cockpit primitives and defaults viewerRole safely to member", async () => {
    await render(<EnterpriseBots initialData={DATA} />);
    expect(container.querySelector(".cockpit-strip")).toBeTruthy();
    expect(container.querySelectorAll(".cockpit-strip .cockpit-cell").length).toBe(4);
    expect(container.querySelector(".cockpit-toolbar.tactile-card")).toBeTruthy();
    expect(container.querySelectorAll(".tactile-card").length).toBeGreaterThanOrEqual(3);
    // Page-owned markup only: components/enterprise-bots/* tokens are Wave 3b scope.
    for (const sel of [".cockpit-strip", ".cockpit-toolbar"]) expect(container.querySelector(sel)!.outerHTML).not.toMatch(/openbot|#a3e635|#2563eb|#60a5fa|lime-/i);
    await click(tabButton("terminals"));
    const dds = [...detail().querySelectorAll("dd")].map((d) => d.textContent?.trim());
    expect(dds).toContain("member");
    expect(dds).not.toContain("admin");
  });

  it("opens 커넥터 연결 dialog, submits bot creation, and shows one-time pcp_bot_ token banner", async () => {
    const onCreateBot = vi.fn().mockResolvedValue({
      bot: { id: "b-new", name: "Release Assistant", kind: "team", status: "active", callableBy: "team", dataScope: "team", capabilities: ["deploy.check"] },
      inboundToken: "pcp_bot_secret_once_123",
    });
    await render(<EnterpriseBots initialData={DATA} onCreateBot={onCreateBot} />);
    await click(button("커넥터 연결"));
    const dialog = container.querySelector('[role="dialog"][aria-label="커넥터 연결"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/openbot/i);
    await setControlValue(dialog.querySelector<HTMLInputElement>('input[aria-label="봇 이름"]')!, "Release Assistant");
    await setControlValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="봇 종류"]')!, "company");
    await setControlValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="호출 권한"]')!, "company");
    await setControlValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="데이터 범위"]')!, "team");
    await setControlValue(dialog.querySelector<HTMLInputElement>('input[aria-label="웹훅 URL"]')!, "https://bots.example.com/hook");
    await setControlValue(dialog.querySelector<HTMLInputElement>('input[aria-label="역량"]')!, "deploy.check, logs.read");
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onCreateBot).toHaveBeenCalledWith(expect.objectContaining({ name: "Release Assistant", kind: "company", callableBy: "company", dataScope: "team", webhookUrl: "https://bots.example.com/hook", capabilities: ["deploy.check", "logs.read"] }));
    expect(container.querySelector("[data-issued-token]")?.textContent).toBe("pcp_bot_secret_once_123");
  });

  it("defaults 커넥터 연결 kind to company and submits without teamId", async () => {
    const onCreateBot = vi.fn().mockResolvedValue(undefined);
    await render(<EnterpriseBots initialData={{ ...DATA, channels: [] }} onCreateBot={onCreateBot} />);
    await click(button("커넥터 연결"));

    const dialog = container.querySelector('[role="dialog"][aria-label="커넥터 연결"]')!;
    expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="봇 종류"]')!.value).toBe("company");
    expect(dialog.querySelector('select[aria-label="봇 팀"]')).toBeNull();
    await setControlValue(dialog.querySelector<HTMLInputElement>('input[aria-label="봇 이름"]')!, "Company Helper");
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    const payload = onCreateBot.mock.calls[0]?.[0];
    expect(payload).toMatchObject({ name: "Company Helper", kind: "company" });
    expect(payload).not.toHaveProperty("teamId");
  });

  it("requires and sends teamId only when connector kind is team", async () => {
    const onCreateBot = vi.fn().mockResolvedValue(undefined);
    await render(
      <EnterpriseBots
        initialData={DATA}
        teams={[{ id: "team-1", name: "Platform" }, { id: "team-2", name: "Sales" }]}
        onCreateBot={onCreateBot}
      />,
    );
    await click(button("커넥터 연결"));

    const dialog = container.querySelector('[role="dialog"][aria-label="커넥터 연결"]')!;
    await setControlValue(dialog.querySelector<HTMLInputElement>('input[aria-label="봇 이름"]')!, "Team Helper");
    await setControlValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="봇 종류"]')!, "team");
    const teamSelect = dialog.querySelector<HTMLSelectElement>('select[aria-label="봇 팀"]')!;
    expect([...teamSelect.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["팀 선택...", "Platform", "Sales"]);

    const submitBtn = [...dialog.querySelectorAll("button")].find((b) => b.getAttribute("type") === "submit")!;
    expect(submitBtn.hasAttribute("disabled")).toBe(true);
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onCreateBot).not.toHaveBeenCalled();

    await setControlValue(teamSelect, "team-2");
    expect(submitBtn.hasAttribute("disabled")).toBe(false);
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onCreateBot).toHaveBeenCalledWith(expect.objectContaining({ name: "Team Helper", kind: "team", teamId: "team-2" }));
  });

  it("creates a team inline in 커넥터 연결, selects it, and submits its teamId", async () => {
    const createdTeam = { id: "team-new", companyId: "company-1", name: "Revenue Operations", slug: "revenue-operations" };
    const createTeam = vi.spyOn(enterpriseBotsApi, "createTeam").mockResolvedValue(createdTeam);
    const onCreateBot = vi.fn().mockResolvedValue(undefined);
    const queryClient = new QueryClient();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    await render(
      <QueryClientProvider client={queryClient}>
        <EnterpriseBots initialData={DATA} companyId="company-1" teams={[]} onCreateBot={onCreateBot} />
      </QueryClientProvider>,
    );
    await click(button("커넥터 연결"));

    const dialog = container.querySelector('[role="dialog"][aria-label="커넥터 연결"]')!;
    await setControlValue(dialog.querySelector<HTMLInputElement>('input[aria-label="봇 이름"]')!, "Team Helper");
    await setControlValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="봇 종류"]')!, "team");

    const inline = dialog.querySelector<HTMLFormElement>("[data-create-team-inline]")!;
    expect(inline).toBeTruthy();
    expect(inline.parentElement!.closest("form")).toBeNull();
    await setControlValue(inline.querySelector<HTMLInputElement>('input[aria-label="Team name"]')!, "Revenue Operations");
    await setControlValue(inline.querySelector<HTMLInputElement>('input[aria-label="Team slug"]')!, "revenue-operations");
    await act(async () => {
      inline.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(createTeam).toHaveBeenCalledWith("company-1", { name: "Revenue Operations", slug: "revenue-operations" });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.enterpriseBots.teams("company-1") });
    const teamSelect = dialog.querySelector<HTMLSelectElement>('select[aria-label="봇 팀"]')!;
    expect([...teamSelect.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["팀 선택...", "Revenue Operations"]);
    expect(teamSelect.value).toBe("team-new");
    const submitBtn = [...dialog.querySelectorAll("button")].find((b) => b.getAttribute("type") === "submit")!;
    expect(submitBtn.hasAttribute("disabled")).toBe(false);
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onCreateBot).toHaveBeenCalledWith(expect.objectContaining({ name: "Team Helper", kind: "team", teamId: "team-new" }));
    queryClient.clear();
  });

  it("opens Register Terminal dialog and shows TerminalPairingBanner with env-var daemon & doctor commands on submit", async () => {
    const onRegisterTerminalSubmit = vi.fn().mockResolvedValue({
      terminal: { id: "t-new", companyId: "c-1", kind: "worker_node", name: "gpu-worker-01", ownerUserId: null, teamId: null, botId: null, transport: "tailscale_direct", status: "offline", lastSeenAt: null, revokedAt: null },
      token: "pcp_term_once_999",
    });
    await render(<EnterpriseBots initialData={DATA} onRegisterTerminalSubmit={onRegisterTerminalSubmit} />);
    await click(button("터미널 등록"));
    const dialog = container.querySelector('[role="dialog"][aria-label="Register Terminal"]')!;
    expect(dialog).toBeTruthy();
    await setControlValue(dialog.querySelector<HTMLInputElement>('input[aria-label="Terminal Name"]')!, "gpu-worker-01");
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onRegisterTerminalSubmit).toHaveBeenCalledWith({ name: "gpu-worker-01", kind: "personal_terminal", transport: "outbound_wss" });
    const banner = container.querySelector("[data-terminal-pairing-banner]")!;
    expect(banner).toBeTruthy();
    expect(banner.getAttribute("data-pairing-status")).toBe("waiting");
    const snippet = banner.querySelector("[data-pairing-snippet]")?.textContent ?? "";
    expect(snippet).toContain("export PAPERWORK_TERMINAL_TOKEN='pcp_term_once_999'");
    expect(snippet).toContain("paperwork-bot daemon --server");
    expect(banner.querySelector("[data-doctor-snippet]")?.textContent).toContain("paperwork-bot doctor");
  });

  it("requires a team for worker_node registration and sends teamId in the payload", async () => {
    const onRegisterTerminalSubmit = vi.fn().mockResolvedValue({
      terminal: { id: "t-n1", companyId: "c-1", kind: "worker_node", name: "gpu-worker-02", ownerUserId: null, teamId: "team-1", botId: null, transport: "outbound_wss", status: "offline", lastSeenAt: null, revokedAt: null },
      token: "pcp_term_once_777",
    });

    await render(
      <EnterpriseBots
        initialData={DATA}
        teams={[{ id: "team-1", name: "Platform" }, { id: "team-2", name: "Sales" }]}
        onRegisterTerminalSubmit={onRegisterTerminalSubmit}
      />,
    );
    await click(button("터미널 등록"));

    const dialog = container.querySelector('[role="dialog"][aria-label="Register Terminal"]')!;
    // personal_terminal (default) shows no team selector and submits without teamId.
    expect(dialog.querySelector('select[aria-label="Terminal Team"]')).toBeNull();

    await setControlValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="Terminal Kind"]')!, "worker_node");
    const teamSelect = dialog.querySelector<HTMLSelectElement>('select[aria-label="Terminal Team"]')!;
    expect(teamSelect).toBeTruthy();
    expect([...teamSelect.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["Select a team...", "Platform", "Sales"]);

    const nameInput = dialog.querySelector<HTMLInputElement>('input[aria-label="Terminal Name"]')!;
    await setControlValue(nameInput, "gpu-worker-02");
    // Without a team the submit stays disabled and no payload is sent.
    const submitBtn = [...dialog.querySelectorAll("button")].find((b) => b.getAttribute("type") === "submit")!;
    expect(submitBtn.hasAttribute("disabled")).toBe(true);
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onRegisterTerminalSubmit).not.toHaveBeenCalled();

    await setControlValue(teamSelect, "team-1");
    expect(submitBtn.hasAttribute("disabled")).toBe(false);
    await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onRegisterTerminalSubmit).toHaveBeenCalledWith({
      name: "gpu-worker-02",
      kind: "worker_node",
      transport: "outbound_wss",
      teamId: "team-1",
    });
    expect(container.querySelector("[data-terminal-pairing-banner]")).toBeTruthy();
  });

  it("shows an explicit error when the team list fails to load for worker_node", async () => {
    await render(<EnterpriseBots initialData={DATA} teams={[]} teamsLoadError="network down" />);
    await click(button("터미널 등록"));
    const dialog = container.querySelector('[role="dialog"][aria-label="Register Terminal"]')!;
    await setControlValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="Terminal Kind"]')!, "worker_node");
    const err = dialog.querySelector('[data-teams-error="true"]');
    expect(err).toBeTruthy();
    expect(err!.textContent).toContain("Failed to load teams");
    expect(err!.textContent).toContain("network down");
  });

  it("wires Bot 연결 테스트, 일시정지, confirmed 봇 폐기 and Terminal Stop/Revoke live action callbacks", async () => {
    const onPingBot = vi.fn().mockResolvedValue({ ok: true, status: 200, latencyMs: 38 });
    const onUpdateBot = vi.fn().mockResolvedValue(undefined);
    const onDeleteBot = vi.fn().mockResolvedValue(undefined);
    const onCommandTerminal = vi.fn().mockResolvedValue(undefined);

    await render(<EnterpriseBots initialData={DATA} viewerId="u-admin" viewerRole="admin" onPingBot={onPingBot} onUpdateBot={onUpdateBot} onDeleteBot={onDeleteBot} onCommandTerminal={onCommandTerminal} />);

    await click(button("연결 테스트"));
    expect(onPingBot).toHaveBeenCalledWith("b1");
    expect(detail().querySelector("[data-ping-result]")?.textContent).toContain("38ms");
    expect(detail().querySelector("[data-health-sparkline]")).toBeTruthy();

    await click(button("일시정지"));
    expect(onUpdateBot).toHaveBeenCalledWith("b1", { status: "paused" });

    // 봇 폐기 requires 2-step inline confirmation before invoking revoke API.
    await click(button("봇 폐기"));
    expect(onDeleteBot).not.toHaveBeenCalled();
    expect(detail().querySelector("[data-revoke-confirm]")?.textContent).toContain("정말 이 봇을 폐기할까요?");
    await click(detail().querySelector("[data-confirm-revoke-bot]"));
    expect(onDeleteBot).toHaveBeenCalledWith("b1");

    await click(tabButton("terminals"));
    expect(detail().querySelector("[data-terminal-telemetry-card]")).toBeTruthy();
    expect(detail().querySelector("[data-health-sparkline]")).toBeTruthy();
    await click(button("Stop"));
    expect(onCommandTerminal).toHaveBeenCalledWith("t1", "stop");
    await click(button("Revoke"));
    expect(onCommandTerminal).toHaveBeenCalledWith("t1", "revoke");
  });

  it("wires CapabilityMatrix in BotDetail, ChannelInvokePreview in ChannelDetail, and ApprovalQueueDrawer from telemetry strip", async () => {
    const onUpdateBotCapabilities = vi.fn().mockResolvedValue(undefined);
    const onPreviewChannelInvoke = vi.fn().mockResolvedValue({ outcome: "allowed", forcedFilter: { companyId: "c1" }, summary: "Allowed under company scope" });
    const onApprovalDecision = vi.fn().mockResolvedValue(undefined);
    await render(<EnterpriseBots initialData={DATA} viewerId="u-admin" viewerRole="admin" onUpdateBotCapabilities={onUpdateBotCapabilities} onPreviewChannelInvoke={onPreviewChannelInvoke} onApprovalDecision={onApprovalDecision} auditEntries={[{ id: "ev-1", timestamp: "2026-11-26T00:59:00.000Z", actor: "u-maya", action: "bot.channel.invoke", outcome: "allowed", detail: "web.search" }]} />);
    const matrix = detail().querySelector("[data-capability-matrix]")!;
    expect(matrix).toBeTruthy();
    await click(matrix.querySelector<HTMLButtonElement>('button[aria-label="Requires approval for web.search"]')!);
    await click(matrix.querySelector<HTMLButtonElement>("[data-save-matrix]")!);
    expect(onUpdateBotCapabilities).toHaveBeenCalledWith("b1", [{ capabilityKey: "web.search", callableBy: "company", dataScope: "company", requiresApproval: true }]);
    await click([...container.querySelectorAll(".cockpit-strip .cockpit-cell")][3]);
    const drawer = container.querySelector('[role="dialog"][aria-label="Pending Owner Approvals"]')!;
    expect(drawer).toBeTruthy();
    expect(tabButton("bots")?.getAttribute("aria-pressed")).toBe("true");
    await click([...drawer.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Approve"));
    expect(onApprovalDecision).toHaveBeenCalledWith("pa1", "approve");
    await click(drawer.querySelector('button[aria-label="Close approvals drawer"]'));
    expect(container.querySelector('[role="dialog"][aria-label="Pending Owner Approvals"]')).toBeNull();
    await click(tabButton("channels"));
    const preview = detail().querySelector('[data-channel-invoke-preview="c1"]')!;
    expect(preview).toBeTruthy();
    expect(preview.querySelector('[data-audit-entry="ev-1"]')).toBeTruthy();
    await click([...preview.querySelectorAll("button")].find((b) => b.textContent?.includes("Run Dry-Run")));
    expect(onPreviewChannelInvoke).toHaveBeenCalledWith({ channelId: "c1", targetBotId: "b1", capabilityKey: "web.search", executionTarget: "channel_only" });
    expect(preview.querySelector('[data-preview-outcome="allowed"]')).toBeTruthy();
  });

  it("renders unified shell tabs without the duplicate page-top pairing card", async () => {
    await render(<EnterpriseBots initialData={DATA} />);
    expect(tabButton("endpoints")?.textContent).toContain("개인 단말");
    expect(tabButton("external-channels")?.textContent).toContain("외부 채널");
    expect(container.querySelector('[aria-label="개인 단말 봇 설치 · 연결"]')).toBeNull();
  });

  it("opens endpoints tab with the device.guide checklist and embedded personal endpoints", async () => {
    mockEndpointApis();
    await renderShell(<EnterpriseBots initialData={DATA} companyId="company-1" />);
    await click(tabButton("endpoints"));
    await flush();
    expect(container.querySelector('[data-testid="bot-control-plane-endpoints"]')).toBeTruthy();
    expect(container.textContent).toContain("처음 연결하시나요? 연결 순서 보기"); expect(container.textContent).not.toContain("device.guide"); expect(container.textContent).not.toContain("paperwork.example.com");
    expect(container.textContent).toContain("paperwork-bot endpoint-doctor"); expect(container.textContent).toContain(window.location.origin); expect(container.textContent).not.toContain("endpoint-doctor --server");
    expect(container.querySelector('[data-testid="endpoint-pairing-card"]')).toBeTruthy();
    expect(container.querySelector("h1")).toBeNull();
  });

  it("uses the ?tab= query as the initial shell tab fallback", async () => {
    mockEndpointApis();
    window.history.pushState({}, "", "/bots?tab=endpoints");
    try {
      await renderShell(<EnterpriseBots initialData={DATA} companyId="company-1" />);
      expect(tabButton("endpoints")?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector('[data-testid="bot-control-plane-endpoints"]')).toBeTruthy();
    } finally {
      window.history.pushState({}, "", "/bots");
    }
  });

  it("renders the external channels panel for initialTab", async () => {
    mockChannelApis();
    await renderShell(<EnterpriseBots initialData={DATA} companyId="company-1" initialTab="external-channels" />);
    expect(container.querySelector('[data-testid="bot-control-plane-external-channels"]')).toBeTruthy();
    expect(tabButton("external-channels")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("외부 메신저 채널");
  });

  it("syncs ?tab= URL state while preserving params/hash, responds to popstate, hides non-cockpit controls, and passes companyId/embedded to ChannelConfig", async () => {
    mockEndpointApis();
    mockChannelApis();
    window.history.replaceState(null, "", "/bots?view=compact#top");
    await renderShell(<EnterpriseBots initialData={DATA} companyId="company-custom-42" />);
    expect(container.querySelector('input[aria-label="엔터프라이즈 봇 검색"]')).toBeTruthy();
    expect(button("커넥터 연결")).toBeTruthy();
    expect(button("터미널 등록")).toBeTruthy();

    await click(tabButton("endpoints"));
    await flush();
    expect(window.location.pathname).toBe("/bots");
    expect(window.location.search).toBe("?view=compact&tab=endpoints");
    expect(window.location.hash).toBe("#top");
    expect(container.querySelector('input[aria-label="엔터프라이즈 봇 검색"]')).toBeNull();
    expect(button("커넥터 연결")).toBeUndefined();
    expect(button("터미널 등록")).toBeUndefined();

    await click(tabButton("external-channels"));
    await flush();
    expect(window.location.search).toBe("?view=compact&tab=external-channels");
    expect(channelApi.getConfig).toHaveBeenCalledWith("company-custom-42");
    expect(container.querySelector("h1")).toBeNull();
    expect(container.querySelector("h2")?.textContent).toContain("외부 메신저 채널");
    expect(container.querySelector('input[aria-label="엔터프라이즈 봇 검색"]')).toBeNull();

    const stripCells = [...container.querySelectorAll(".cockpit-strip .cockpit-cell")];
    await click(stripCells[1]);
    expect(window.location.search).toBe("?view=compact&tab=terminals");
    expect(container.querySelector('input[aria-label="엔터프라이즈 봇 검색"]')).toBeTruthy();

    window.history.replaceState(null, "", "/bots?view=compact&tab=endpoints#top");
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(tabButton("endpoints")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps destructive 팀 삭제 out of team-filter-bar until team overflow modal confirms", async () => {
    const onDeleteTeam = vi.fn().mockResolvedValue(undefined);
    await render(<EnterpriseBots initialData={DATA} viewerRole="admin" teams={[{ id: "team-1", name: "Platform" }]} onDeleteTeam={onDeleteTeam} />);
    await click(container.querySelector('[data-team-filter="team-1"]'));
    const filterBar = container.querySelector('[data-testid="team-filter-bar"]')!;
    expect(filterBar.textContent).not.toContain("팀 삭제");
    expect(container.querySelector('[data-team-delete-dialog="team-1"]')).toBeNull();
    await click(container.querySelector('[data-team-overflow="team-1"]'));
    expect(container.querySelector('[data-team-delete-dialog="team-1"]')).toBeTruthy();
    expect(onDeleteTeam).not.toHaveBeenCalled();
    await click(container.querySelector("[data-confirm-delete-team]"));
    expect(onDeleteTeam).toHaveBeenCalledWith("team-1");
  });

  it("purges Konglish leaks, hides raw IDs in 고급 정보 details, and supports j/k ledger navigation", async () => {
    const richData: EnterpriseBotsData = {
      ...DATA,
      bots: [{ ...DATA.bots[0], agentId: "agent-raw-99", tokenSecretId: "sec-raw-88" }, DATA.bots[1], DATA.bots[2]],
    };
    await render(<EnterpriseBots initialData={richData} />);
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="엔터프라이즈 봇 검색"]')!;
    expect(searchInput.placeholder).toBe("봇 이름·소유자 검색");
    expect(container.textContent).not.toMatch(/Search bots\.\.\.|1 approvals|No bots registered\.|Owner:|1 cap\b/);
    expect(container.textContent).toContain("담당 Ops · 기능 1개");
    expect(detail().querySelector("[data-advanced-details] summary")?.textContent).toBe("고급 정보");
    expect(detail().querySelector("[data-advanced-details]")?.hasAttribute("open")).toBe(false);
    expect(detail().querySelector("[data-agent-id]")?.textContent).toBe("agent-raw-99");
    expect(detail().querySelector("[data-token-secret]")?.textContent).toBe("sec-raw-88");

    // j/k moves ledger selection, but ignores typing inside search input.
    await act(async () => { searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
    expect(detail().querySelector("h2")?.textContent).toBe("Research Copilot");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
    expect(detail().querySelector("h2")?.textContent).toBe("Standup Scribe");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true })); });
    expect(detail().querySelector("h2")?.textContent).toBe("Research Copilot");

    await click(tabButton("channels"));
    expect(container.textContent).toContain("멤버 3명");
    expect(container.textContent).toContain("승인 1건");
    expect(container.textContent).not.toContain("1 approvals");
  });

  it("opens MobileInspectorDrawer with h-dvh on <xl screens instead of order-first", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    }));
    try {
      await render(<EnterpriseBots initialData={DATA} />);
      expect(container.innerHTML).not.toContain("order-first");
      expect(container.querySelector('[data-testid="mobile-inspector-drawer"]')).toBeNull();
      const rows = [...container.querySelectorAll('[data-testid="enterprise-bots-list"] [role="button"]')];
      await click(rows[1]);
      const drawer = container.querySelector('[data-testid="mobile-inspector-drawer"]')!;
      expect(drawer).toBeTruthy();
      expect(drawer.className).toContain("h-dvh");
      expect(drawer.textContent).toContain("Standup Scribe");
      await click(drawer.querySelector('button[aria-label="상세 패널 닫기"]'));
      expect(container.querySelector('[data-testid="mobile-inspector-drawer"]')).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
