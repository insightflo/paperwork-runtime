import type { Company } from "@paperwork/shared";
import type {
  BotCapabilityMatrixEntry, BotTerminalTransport, CreateBotInput, EnterpriseBotAuditEvent,
  EnterpriseBotCallableBy, EnterpriseBotsSnapshot, HealthSample, TerminalTelemetry,
} from "../../api/enterprise-bots";
import type { BotCapabilityRule } from "./CapabilityMatrix";
import type { ChannelAuditEntry } from "./ChannelInvokePreview";

export type BotKind = "personal" | "team" | "company";
export type CallableBy = "owner" | "self_only" | "team" | "company";
export type DataScope = "self" | "team" | "company";
export type BotStatus = "active" | "paused" | "revoked";
export type TerminalKind = "personal_terminal" | "worker_node";
export type TerminalStatus = "online" | "offline" | "revoked";
export type ViewerRole = "owner" | "admin" | "member";
export type CockpitTab = "bots" | "terminals" | "channels";
export type ShellTab = CockpitTab | "endpoints" | "external-channels";

export interface EnterpriseBot {
  id: string; name: string; kind: BotKind; status: BotStatus; callableBy: CallableBy; dataScope: DataScope;
  capabilities: string[]; capabilityRules?: BotCapabilityRule[]; ownerName: string; agentId?: string | null;
  webhookUrl?: string | null; tokenSecretId?: string | null; apiSecretId?: string | null;
  lastPingStatus?: string | null; lastPingLatencyMs?: number | null; healthHistory?: HealthSample[];
}
export interface ClientTerminal {
  id: string; name: string; kind: TerminalKind; status: TerminalStatus; ownerId: string; ownerName: string;
  lastHeartbeatAt: string | null; transport?: BotTerminalTransport; telemetry?: TerminalTelemetry | null; healthHistory?: HealthSample[];
}
export interface Channel { id: string; name: string; members: string[]; }
export interface PendingOwnerApproval {
  id: string; channelId: string; botId: string; botName: string; fromUserName: string;
  toTerminalId: string; toTerminalName: string; toOwnerName: string; action: string; requestedAt: string;
}
export interface EnterpriseBotsData { bots: EnterpriseBot[]; terminals: ClientTerminal[]; channels: Channel[]; pendingApprovals: PendingOwnerApproval[]; now?: string; }
export interface AttachBotSubmitPayload extends CreateBotInput { newSecretName?: string; newSecretValue?: string; }
export interface RegisterTerminalSubmitPayload { name: string; kind: TerminalKind; transport: BotTerminalTransport; teamId?: string; }
export interface IssuedTokenBanner { label: string; token: string; hint: string; }
export interface PairingBannerState { terminalId: string; terminalName: string; oneTimeToken: string; lastSeenAt: string | null; }

export const EXEC_OWNER_ONLY_REASON = "Exec is owner-only on a personal terminal. Non-owner admins can Stop or Revoke this session but cannot run commands as its owner.";
const SCOPE_RANK: Record<DataScope, number> = { self: 0, team: 1, company: 2 };

export function deriveBotDataScope(rules: ReadonlyArray<Pick<BotCapabilityRule, "dataScope">>, fallback?: DataScope): DataScope {
  if (rules.length === 0) return fallback ?? "self";
  return rules.reduce<DataScope>((max, r) => (SCOPE_RANK[r.dataScope] > SCOPE_RANK[max] ? r.dataScope : max), "self");
}

function normalizeCapabilityEntry(
  raw: string | Partial<BotCapabilityMatrixEntry>, defaultCallable: EnterpriseBotCallableBy,
  defaultScope: DataScope, defaultApproval: boolean,
): BotCapabilityRule | null {
  if (typeof raw === "string") {
    const capabilityKey = raw.trim();
    return capabilityKey ? { capabilityKey, callableBy: defaultCallable, dataScope: defaultScope, requiresApproval: defaultApproval } : null;
  }
  if (!raw || typeof raw !== "object" || typeof raw.capabilityKey !== "string") return null;
  const capabilityKey = raw.capabilityKey.trim();
  return capabilityKey ? { capabilityKey, callableBy: raw.callableBy ?? defaultCallable, dataScope: raw.dataScope ?? defaultScope, requiresApproval: raw.requiresApproval ?? defaultApproval } : null;
}

/** Exec policy: worker nodes are shared; a personal terminal only executes for its owner. */
export function execPolicy(terminal: ClientTerminal, viewerId: string): { enabled: boolean; reason: string | null } {
  return terminal.kind !== "personal_terminal" || terminal.ownerId === viewerId ? { enabled: true, reason: null } : { enabled: false, reason: EXEC_OWNER_ONLY_REASON };
}

export function resolveViewerRole(explicitRole: ViewerRole | undefined, selectedCompany: Company | null): ViewerRole {
  if (explicitRole) return explicitRole;
  const companyRole = (selectedCompany as (Company & { myRole?: unknown }) | null)?.myRole;
  return companyRole === "owner" || companyRole === "admin" || companyRole === "member" ? companyRole : "member";
}

export function isCockpitTab(tab: ShellTab): tab is CockpitTab { return tab === "bots" || tab === "terminals" || tab === "channels"; }

export function normalizeSnapshot(snapshot: EnterpriseBotsSnapshot): EnterpriseBotsData {
  return {
    now: snapshot.now ?? new Date().toISOString(),
    bots: (snapshot.bots ?? []).map((b) => {
      const defaultCallable: EnterpriseBotCallableBy = b.callableBy === "owner" ? "self_only" : b.callableBy;
      const capabilityRules = (b.capabilities ?? [])
        .map((c) => normalizeCapabilityEntry(c, defaultCallable, b.dataScope ?? "self", b.kind === "personal"))
        .filter((r): r is BotCapabilityRule => r !== null);
      const tokenSecretId = b.tokenSecretId ?? b.apiSecretId ?? null;
      return {
        id: b.id, name: b.name, kind: b.kind, status: b.status, callableBy: b.callableBy,
        dataScope: deriveBotDataScope(capabilityRules, b.dataScope),
        capabilities: capabilityRules.map((r) => r.capabilityKey), capabilityRules,
        ownerName: b.ownerName ?? b.ownerUserId ?? "Company", agentId: b.agentId ?? null,
        webhookUrl: b.webhookUrl ?? null, tokenSecretId, apiSecretId: tokenSecretId,
        lastPingStatus: b.lastPingStatus ?? null, lastPingLatencyMs: b.lastPingLatencyMs ?? null,
        healthHistory: b.healthHistory ?? [],
      };
    }),
    terminals: (snapshot.terminals ?? []).map((t) => ({
      id: t.id, name: t.name, kind: t.kind, status: t.status, ownerId: t.ownerUserId ?? "",
      ownerName: t.ownerName ?? t.ownerUserId ?? "Company", lastHeartbeatAt: t.lastHeartbeatAt ?? t.lastSeenAt ?? null,
      transport: t.transport, telemetry: t.telemetry ?? null, healthHistory: t.healthHistory ?? [],
    })),
    channels: (snapshot.channels ?? []).map((c) => ({ id: c.id, name: c.name, members: c.members ?? [] })),
    pendingApprovals: snapshot.pendingApprovals ?? [],
  };
}

export function mapAuditEvents(events: EnterpriseBotAuditEvent[]): ChannelAuditEntry[] {
  return events.map((ev) => {
    const d = ev.details ?? {};
    const outcome = typeof d.outcome === "string" ? d.outcome : typeof d.decision === "string" ? d.decision : "recorded";
    const detail = typeof d.reason === "string" ? d.reason
      : typeof d.capabilityKey === "string" ? `${d.capabilityKey}${typeof d.executionTarget === "string" ? ` · ${d.executionTarget}` : ""}` : null;
    return { id: ev.id, timestamp: ev.createdAt, actor: ev.actorId || ev.actorType, action: ev.action, outcome, detail };
  });
}

export function toCapabilityRules(bot: EnterpriseBot): BotCapabilityRule[] {
  if (bot.capabilityRules) return bot.capabilityRules;
  const defaultCallable: EnterpriseBotCallableBy = bot.callableBy === "owner" ? "self_only" : bot.callableBy;
  return (bot.capabilities as Array<string | Partial<BotCapabilityMatrixEntry>>)
    .map((c) => normalizeCapabilityEntry(c, defaultCallable, bot.dataScope, bot.kind === "personal"))
    .filter((r): r is BotCapabilityRule => r !== null);
}

export function formatRelative(iso: string | null, now: number): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
}

export function statusTone(status: TerminalStatus | BotStatus): "live" | "warn" | "neutral" {
  return status === "online" || status === "active" ? "live" : status === "paused" ? "warn" : "neutral";
}

export const DEMO_ENTERPRISE_BOTS: EnterpriseBotsData = {
  now: "2026-11-26T01:00:00.000Z",
  bots: [
    { id: "b1", name: "Research Copilot", kind: "company", status: "active", callableBy: "company", dataScope: "company", capabilities: ["web.search", "doc.summarize"], ownerName: "Ops" },
    { id: "b2", name: "Standup Scribe", kind: "team", status: "active", callableBy: "team", dataScope: "team", capabilities: ["meetings.transcribe"], ownerName: "Platform" },
    { id: "b3", name: "Inbox Triage", kind: "personal", status: "paused", callableBy: "owner", dataScope: "self", capabilities: ["mail.triage"], ownerName: "Maya" },
  ],
  terminals: [
    { id: "t1", name: "maya-macbook", kind: "personal_terminal", status: "online", ownerId: "u-maya", ownerName: "Maya", lastHeartbeatAt: "2026-11-26T00:59:48.000Z" },
    { id: "t2", name: "build-node-01", kind: "worker_node", status: "online", ownerId: "u-ops", ownerName: "Ops", lastHeartbeatAt: "2026-11-26T00:59:30.000Z" },
    { id: "t3", name: "build-node-02", kind: "worker_node", status: "offline", ownerId: "u-ops", ownerName: "Ops", lastHeartbeatAt: "2026-11-26T00:41:02.000Z" },
  ],
  channels: [{ id: "c1", name: "eng-alerts", members: ["Maya", "Dev", "Ops", "Research Copilot"] }, { id: "c2", name: "releases", members: ["Ops", "Standup Scribe"] }],
  pendingApprovals: [{ id: "pa1", channelId: "c1", botId: "b3", botName: "Inbox Triage", fromUserName: "Dev", toTerminalId: "t1", toTerminalName: "maya-macbook", toOwnerName: "Maya", action: "run mail.triage on owner terminal", requestedAt: "2026-11-26T00:58:10.000Z" }],
};

export const TAB_CLASS = "h-7 cursor-pointer rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors text-muted-foreground hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-xs";
export const PANEL_CLASS = "tactile-card rounded-xl border border-border bg-card";
export const ACTION_BTN_CLASS = "inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50";
export const DANGER_BTN_CLASS = "inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 text-xs font-medium text-destructive transition-colors hover:border-destructive/55 hover:bg-destructive/15 disabled:cursor-not-allowed disabled:opacity-50";
export const PRIMARY_BTN_CLASS = "inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50";
export const INPUT_CLASS = "h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-primary/20";
export const FIELD_GRID_CLASS = "grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs";
export const STATUS_DOT_CLASS: Record<TerminalStatus | BotStatus, string> = {
  online: "bg-emerald-600 animate-pulse dark:bg-emerald-400", offline: "bg-muted-foreground/60",
  active: "bg-emerald-600 animate-pulse dark:bg-emerald-400", paused: "bg-amber-500 dark:bg-amber-400", revoked: "bg-muted-foreground/60",
};
