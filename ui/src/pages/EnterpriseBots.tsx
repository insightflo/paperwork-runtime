import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query";
import { useInRouterContext, useLocation } from "react-router-dom";
import { Bot, Check, Copy, Hash, KeyRound, Laptop, Monitor, PlugZap, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import type { Company, CompanySecret } from "@paperwork/shared";
import { authApi } from "../api/auth";
import { enterpriseBotsApi, type BotCapabilityMatrixEntry, type BotTerminalAction, type CreateBotResponse, type EnterpriseBotTeam, type HealthSample, type PingBotResponse, type RegisterTerminalResponse, type UpdateBotInput } from "../api/enterprise-bots";
import { decideApprovalWithNote, deleteTeam, restoreBot, rotateBotInboundToken, type RotateBotInboundTokenResponse } from "../api/enterprise-bots-admin";
import { secretsApi } from "../api/secrets";
import { EmptyState } from "../components/EmptyState";
import { ApprovalQueueDrawer } from "../components/enterprise-bots/ApprovalQueueDrawer";
import { BotAuditDrilldownBar, EnterpriseTabErrorBoundary } from "../components/enterprise-bots/BotAuditAndTelemetryBar";
import { BotControlPlaneEndpointsTab, BotControlPlaneExternalChannelsTab } from "../components/enterprise-bots/BotControlPlaneTabs";
import { BotDetailPanel, KindTag, SecurityBadge, StatusPill } from "../components/enterprise-bots/BotDetailPanel";
import { ChannelDetailPanel } from "../components/enterprise-bots/ChannelDetailPanel";
import type { ChannelAuditEntry, ChannelInvokePreviewRequest, ChannelInvokePreviewResult } from "../components/enterprise-bots/ChannelInvokePreview";
import { AttachConnectorModal, RegisterTerminalModal } from "../components/enterprise-bots/EnterpriseBotModals";
import { TerminalDetailPanel, WORKER_NODE_EXEC_OWNER_ONLY_REASON, canExecTerminal } from "../components/enterprise-bots/TerminalDetailPanel";
import { TerminalPairingBanner } from "../components/enterprise-bots/TerminalPairingBanner";
import { ACTION_BTN_CLASS, DANGER_BTN_CLASS, DEMO_ENTERPRISE_BOTS, PANEL_CLASS, STATUS_DOT_CLASS, TAB_CLASS, formatRelative, isCockpitTab, mapAuditEvents, normalizeSnapshot, resolveViewerRole, statusTone, type AttachBotSubmitPayload, type CockpitTab, type EnterpriseBotsData, type IssuedTokenBanner, type PairingBannerState, type RegisterTerminalSubmitPayload, type ShellTab, type ViewerRole } from "../components/enterprise-bots/enterprise-bots-view-types";
import { CompanyContext } from "../context/CompanyContext";
import { useToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";

export * from "../components/enterprise-bots/enterprise-bots-view-types";
export { SecurityBadge, WORKER_NODE_EXEC_OWNER_ONLY_REASON, canExecTerminal };

export interface EnterpriseBotsProps {
  companyId?: string; initialTab?: ShellTab; initialData?: EnterpriseBotsData;
  viewerId?: string; viewerRole?: ViewerRole; onRegisterTerminal?: () => void;
  onApprovalDecision?: (approvalId: string, decision: "approve" | "deny", note?: string) => void;
  onCreateBot?: (input: AttachBotSubmitPayload) => Promise<CreateBotResponse | void> | CreateBotResponse | void;
  onRegisterTerminalSubmit?: (input: RegisterTerminalSubmitPayload) => Promise<RegisterTerminalResponse | void> | RegisterTerminalResponse | void;
  onPingBot?: (botId: string) => Promise<PingBotResponse | void> | PingBotResponse | void;
  onUpdateBot?: (botId: string, patch: UpdateBotInput) => Promise<unknown> | void;
  onUpdateBotCapabilities?: (botId: string, capabilities: BotCapabilityMatrixEntry[]) => Promise<unknown> | void;
  onDeleteBot?: (botId: string) => Promise<unknown> | void;
  onRotateBotToken?: (botId: string) => Promise<RotateBotInboundTokenResponse | void> | RotateBotInboundTokenResponse | void;
  onRestoreBot?: (botId: string) => Promise<unknown> | void;
  onCommandTerminal?: (terminalId: string, action: BotTerminalAction) => Promise<unknown> | void;
  onPreviewChannelInvoke?: (request: ChannelInvokePreviewRequest) => Promise<ChannelInvokePreviewResult | void> | ChannelInvokePreviewResult | void;
  onDeleteTeam?: (teamId: string) => Promise<unknown> | void; onRetryTeams?: () => void;
  auditEntries?: ChannelAuditEntry[]; teams?: EnterpriseBotTeam[]; teamsLoadError?: string | null;
}

const SHELL_TABS = [
  { key: "bots", label: "커넥터 · 권한", icon: Bot, empty: "No bots registered." },
  { key: "terminals", label: "런타임 노드", icon: Monitor, empty: "No terminals registered." },
  { key: "channels", label: "채널 · 멘션", icon: Hash, empty: "No shared channels yet." },
  { key: "endpoints", label: "개인 단말", icon: Laptop, empty: "No personal endpoints registered." },
  { key: "external-channels", label: "외부 채널", icon: PlugZap, empty: "No external channels configured." },
] as const;

const queryShellTab = (search = typeof window === "undefined" ? "" : window.location.search): ShellTab | null => {
  const key = new URLSearchParams(search).get("tab");
  return SHELL_TABS.some((t) => t.key === key) ? (key as ShellTab) : null;
};
const querySelectedId = (search = typeof window === "undefined" ? "" : window.location.search): string | null =>
  new URLSearchParams(search).get("id")?.trim() || null;

function RouterSearchSync({ onChange }: { onChange: (search: string) => void }) {
  const { search } = useLocation();
  const prevRef = useRef(search), cbRef = useRef(onChange);
  cbRef.current = onChange;
  useEffect(() => { if (prevRef.current !== search) { prevRef.current = search; cbRef.current(search); } }, [search]);
  return null;
}

export function EnterpriseBots(props: EnterpriseBotsProps) {
  const companyCtx = useContext(CompanyContext);
  const queryClient = useContext(QueryClientContext);
  if (!props.initialData && companyCtx?.selectedCompanyId && queryClient) {
    return <LiveEnterpriseBots {...props} companyId={companyCtx.selectedCompanyId} selectedCompany={companyCtx.selectedCompany} />;
  }
  return (
    <EnterpriseBotsCockpit
      {...props} companyId={props.companyId ?? companyCtx?.selectedCompanyId ?? ""} data={props.initialData ?? DEMO_ENTERPRISE_BOTS}
      viewerId={props.viewerId ?? ""} viewerRole={resolveViewerRole(props.viewerRole, companyCtx?.selectedCompany ?? null)}
      secrets={[]} isLoading={false} loadError={null} auditEntries={props.auditEntries ?? []}
      teams={props.teams ?? []} teamsLoadError={props.teamsLoadError ?? null}
    />
  );
}

function LiveEnterpriseBots(props: EnterpriseBotsProps & { companyId: string; selectedCompany: Company | null }) {
  const { companyId, selectedCompany } = props;
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const snapshotQuery = useQuery({ queryKey: queryKeys.enterpriseBots.snapshot(companyId), queryFn: () => enterpriseBotsApi.getSnapshot(companyId), refetchInterval: 10_000 });
  const teamsQuery = useQuery({ queryKey: queryKeys.enterpriseBots.teams(companyId), queryFn: () => enterpriseBotsApi.listTeams(companyId) });
  const auditQuery = useQuery({ queryKey: queryKeys.enterpriseBots.audit(companyId), queryFn: () => enterpriseBotsApi.getAudit(companyId, 50) });
  const secretsQuery = useQuery({ queryKey: queryKeys.secrets.list(companyId), queryFn: () => secretsApi.list(companyId) });
  const sessionQuery = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession(), retry: false });

  const normalizedData = useMemo<EnterpriseBotsData>(() => {
    if (!snapshotQuery.data) return { bots: [], terminals: [], channels: [], pendingApprovals: [] };
    const snap = normalizeSnapshot(snapshotQuery.data);
    const bt = new Map(snapshotQuery.data.bots.map((b) => [b.id, b.teamId ?? null]));
    const tt = new Map(snapshotQuery.data.terminals.map((t) => [t.id, t.teamId ?? null]));
    return { ...snap, bots: snap.bots.map((b) => ({ ...b, teamId: bt.get(b.id) ?? null })), terminals: snap.terminals.map((t) => ({ ...t, teamId: tt.get(t.id) ?? null })) };
  }, [snapshotQuery.data]);
  const resolvedAuditEntries = useMemo<ChannelAuditEntry[]>(() => props.auditEntries ?? mapAuditEvents(auditQuery.data?.events ?? []), [props.auditEntries, auditQuery.data]);
  const invalidateSnapshot = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.enterpriseBots.snapshot(companyId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.enterpriseBots.audit(companyId) }),
  ]);

  const handleCreateBot = async (input: AttachBotSubmitPayload) => {
    if (props.onCreateBot) return props.onCreateBot(input);
    let tokenSecretId = input.tokenSecretId ?? input.apiSecretId ?? null;
    if (input.newSecretName && input.newSecretValue) { tokenSecretId = (await secretsApi.create(companyId, { name: input.newSecretName, value: input.newSecretValue })).id; void queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(companyId) }); }
    const { newSecretName: _n, newSecretValue: _v, ...botBody } = input;
    const res = await enterpriseBotsApi.createBot(companyId, { ...botBody, tokenSecretId, apiSecretId: null });
    await invalidateSnapshot(); pushToast({ title: `커넥터 "${res.bot.name}" 연결됨`, body: res.inboundToken ? "Copy the one-time inbound token now." : undefined, tone: "success" }); return res;
  };
  const handleRegisterTerminalSubmit = async (input: RegisterTerminalSubmitPayload) => {
    if (props.onRegisterTerminalSubmit) return props.onRegisterTerminalSubmit(input);
    const res = await enterpriseBotsApi.registerTerminal({ companyId, name: input.name, kind: input.kind, transport: input.transport, ...(input.kind === "worker_node" && input.teamId ? { teamId: input.teamId } : {}) });
    await invalidateSnapshot(); pushToast({ title: `Terminal "${res.terminal.name}" registered`, body: "Copy the one-time terminal token now.", tone: "success" }); return res;
  };
  const handlePingBot = async (botId: string) => {
    if (props.onPingBot) return props.onPingBot(botId);
    const res = await enterpriseBotsApi.pingBot(companyId, botId);
    const okBody = [res.status != null ? `HTTP ${res.status}` : null, res.latencyMs != null ? `${res.latencyMs}ms` : null].filter(Boolean).join(" · ") || "Reachable";
    pushToast({ title: res.ok ? "Bot ping succeeded" : "Bot ping failed", body: res.ok ? okBody : res.error ?? `Status ${res.status ?? "error"}`, tone: res.ok ? "success" : "error" }); return res;
  };
  const handleUpdateBot = async (botId: string, patch: UpdateBotInput) => {
    if (props.onUpdateBot) return props.onUpdateBot(botId, patch);
    const res = await enterpriseBotsApi.updateBot(companyId, botId, patch);
    await invalidateSnapshot(); pushToast({ title: patch.status === "paused" ? "Bot paused" : patch.status === "active" ? "Bot resumed" : "Bot updated", body: res.bot.name, tone: "success" }); return res;
  };
  const handleUpdateBotCapabilities = async (botId: string, capabilities: BotCapabilityMatrixEntry[]) => {
    if (props.onUpdateBotCapabilities) return props.onUpdateBotCapabilities(botId, capabilities);
    const res = await enterpriseBotsApi.updateBotCapabilities(companyId, botId, capabilities);
    await invalidateSnapshot(); pushToast({ title: "Bot capabilities saved", body: `${res.bot.name} (${res.capabilities.length})`, tone: "success" }); return res;
  };
  const handlePreviewChannelInvoke = async (req: ChannelInvokePreviewRequest): Promise<ChannelInvokePreviewResult | void> => {
    if (props.onPreviewChannelInvoke) return props.onPreviewChannelInvoke(req);
    const res = await enterpriseBotsApi.previewChannelInvoke(req.channelId, { companyId, targetBotId: req.targetBotId, capabilityKey: req.capabilityKey, executionTarget: req.executionTarget === "channel_only" ? "none" : req.executionTarget });
    return { outcome: res.outcome, forcedFilter: res.forcedFilter, reasonCode: res.reason, summary: res.reason };
  };
  const handleDeleteBot = async (botId: string) => { if (props.onDeleteBot) return props.onDeleteBot(botId); const res = await enterpriseBotsApi.deleteBot(companyId, botId); await invalidateSnapshot(); pushToast({ title: "Bot revoked", tone: "warn" }); return res; };
  const handleRotateBotToken = async (botId: string) => {
    if (props.onRotateBotToken) return props.onRotateBotToken(botId);
    const res = await rotateBotInboundToken(companyId, botId);
    await invalidateSnapshot(); pushToast({ title: "인바운드 토큰 재발급됨", body: res.inboundToken ? "새 1회용 토큰을 안전한 곳에 저장하세요." : res.bot.name, tone: "success" }); return res;
  };
  const handleRestoreBot = async (botId: string) => { if (props.onRestoreBot) return props.onRestoreBot(botId); const res = await restoreBot(companyId, botId); await invalidateSnapshot(); pushToast({ title: "봇이 복구되었습니다", body: res.name, tone: "success" }); return res; };
  const handleCommandTerminal = async (terminalId: string, action: BotTerminalAction) => {
    if (props.onCommandTerminal) return props.onCommandTerminal(terminalId, action);
    const res = await enterpriseBotsApi.commandTerminal(terminalId, { companyId, action });
    await invalidateSnapshot(); pushToast({ title: `Terminal ${action} ${res.decision.allowed ? "sent" : "blocked"}`, body: res.decision.reason || res.terminal.name, tone: res.decision.allowed ? "success" : "warn" }); return res;
  };
  const handleApprovalDecision = async (approvalId: string, decision: "approve" | "deny", note?: string) => {
    if (props.onApprovalDecision) { note ? props.onApprovalDecision(approvalId, decision, note) : props.onApprovalDecision(approvalId, decision); return; }
    await decideApprovalWithNote(companyId, approvalId, decision, note);
    await invalidateSnapshot(); pushToast({ title: decision === "approve" ? "Channel invocation approved" : "Channel invocation denied", tone: decision === "approve" ? "success" : "warn" });
  };
  const handleDeleteTeam = async (teamId: string) => {
    if (props.onDeleteTeam) return props.onDeleteTeam(teamId);
    await deleteTeam(companyId, teamId);
    await Promise.all([queryClient.invalidateQueries({ queryKey: queryKeys.enterpriseBots.teams(companyId) }), invalidateSnapshot()]); pushToast({ title: "팀이 삭제되었습니다", tone: "warn" });
  };

  return (
    <EnterpriseBotsCockpit
      {...props} companyId={companyId} data={normalizedData} viewerId={props.viewerId ?? sessionQuery.data?.user?.id ?? ""}
      viewerRole={resolveViewerRole(props.viewerRole, selectedCompany)} secrets={secretsQuery.data ?? []} isLoading={snapshotQuery.isLoading}
      loadError={snapshotQuery.error instanceof Error ? snapshotQuery.error.message : null} onRetry={() => void snapshotQuery.refetch()}
      onApprovalDecision={handleApprovalDecision} onCreateBot={handleCreateBot} onRegisterTerminalSubmit={handleRegisterTerminalSubmit}
      onPingBot={handlePingBot} onUpdateBot={handleUpdateBot} onUpdateBotCapabilities={handleUpdateBotCapabilities}
      onDeleteBot={handleDeleteBot} onRotateBotToken={handleRotateBotToken} onRestoreBot={handleRestoreBot}
      onCommandTerminal={handleCommandTerminal} onPreviewChannelInvoke={handlePreviewChannelInvoke}
      onDeleteTeam={handleDeleteTeam} onRetryTeams={() => void teamsQuery.refetch()}
      auditEntries={resolvedAuditEntries} teams={props.teams ?? teamsQuery.data ?? []}
      teamsLoadError={props.teamsLoadError ?? (props.teams !== undefined ? null : teamsQuery.error instanceof Error ? teamsQuery.error.message : null)}
      onActionError={(title, err) => pushToast({ title, body: err instanceof Error ? err.message : "Request failed", tone: "error" })}
    />
  );
}

interface EnterpriseBotsCockpitProps extends Omit<EnterpriseBotsProps, "initialData" | "onApprovalDecision"> {
  companyId: string; data: EnterpriseBotsData; viewerId: string; viewerRole: ViewerRole;
  secrets: CompanySecret[]; isLoading: boolean; loadError: string | null; onRetry?: () => void;
  onApprovalDecision?: (approvalId: string, decision: "approve" | "deny", note?: string) => Promise<void> | void;
  auditEntries: ChannelAuditEntry[]; onActionError?: (title: string, err: unknown) => void;
  teams: EnterpriseBotTeam[]; teamsLoadError: string | null;
}

function EnterpriseBotsCockpit(props: EnterpriseBotsCockpitProps) {
  const { companyId, initialTab, data, viewerId, viewerRole, secrets, isLoading, loadError, onRetry, auditEntries, onActionError, teams, teamsLoadError } = props;
  const queryClient = useContext(QueryClientContext);
  const inRouter = useInRouterContext();
  const [createdTeams, setCreatedTeams] = useState<Record<string, EnterpriseBotTeam[]>>({});
  const [deletedTeamIds, setDeletedTeamIds] = useState<string[]>([]);
  const [teamFilter, setTeamFilter] = useState("all");
  const [confirmDeleteTeamId, setConfirmDeleteTeamId] = useState<string | null>(null);
  const [tab, setTab] = useState<ShellTab>(() => initialTab ?? queryShellTab() ?? "bots");
  const [selected, setSelected] = useState<Partial<Record<CockpitTab, string>>>(() => {
    const startTab = initialTab ?? queryShellTab() ?? "bots", startId = querySelectedId();
    return startId && isCockpitTab(startTab) ? { [startTab]: startId } : {};
  });
  const [search, setSearch] = useState("");
  const [attachOpen, setAttachOpen] = useState(false);
  const [registerTerminalOpen, setRegisterTerminalOpen] = useState(false);
  const [approvalDrawerOpen, setApprovalDrawerOpen] = useState(false);
  const [issuedToken, setIssuedToken] = useState<IssuedTokenBanner | null>(null);
  const [pairingBanner, setPairingBanner] = useState<PairingBannerState | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [pingResults, setPingResults] = useState<Record<string, PingBotResponse>>({});
  const [pingSamples, setPingSamples] = useState<Record<string, HealthSample[]>>({});

  const selectTab = (next: ShellTab) => {
    setTab(next);
    if (initialTab || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", next);
    if (isCockpitTab(next) && selected[next]) url.searchParams.set("id", selected[next]!); else url.searchParams.delete("id");
    window.history.replaceState(null, "", url);
  };
  const syncFromSearch = (rawSearch?: string) => {
    const nextTab = queryShellTab(rawSearch) ?? "bots", nextId = querySelectedId(rawSearch);
    setTab(nextTab);
    if (nextId && isCockpitTab(nextTab)) setSelected((s) => ({ ...s, [nextTab]: nextId }));
  };
  useEffect(() => {
    if (initialTab || typeof window === "undefined") return;
    const onPopState = () => syncFromSearch();
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [initialTab]);

  const now = Date.parse(data.now ?? new Date().toISOString());
  const canAdmin = viewerRole === "owner" || viewerRole === "admin";
  const serverUrl = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://localhost:3100";
  const pairedTerminal = pairingBanner ? data.terminals.find((t) => t.id === pairingBanner.terminalId) : undefined;
  const mergedTeams = useMemo(() => [...new Map([...teams, ...(createdTeams[companyId] ?? [])].map((t) => [t.id, t])).values()].filter((t) => !deletedTeamIds.includes(t.id)), [teams, createdTeams, companyId, deletedTeamIds]);
  const activeTeam = mergedTeams.find((t) => t.id === teamFilter) ?? null;
  const activeTeamId = activeTeam ? activeTeam.id : "all";
  const matchesTeam = (item: { ownerName: string; teamId?: string | null }) => activeTeamId === "all" || item.teamId === activeTeamId || Boolean(activeTeam && item.ownerName.toLowerCase() === activeTeam.name.toLowerCase());
  const q = search.trim().toLowerCase();
  const lists = useMemo(() => ({
    bots: data.bots.filter((b) => matchesTeam(b as { ownerName: string; teamId?: string | null }) && (!q || `${b.name} ${b.ownerName} ${b.kind}`.toLowerCase().includes(q))),
    terminals: data.terminals.filter((t) => matchesTeam(t as { ownerName: string; teamId?: string | null }) && (!q || `${t.name} ${t.ownerName} ${t.kind}`.toLowerCase().includes(q))),
    channels: data.channels.filter((c) => !q || `${c.name} ${c.members.join(" ")}`.toLowerCase().includes(q)),
  }), [data, q, activeTeamId, activeTeam]);
  const visibleTabs = useMemo(() => SHELL_TABS.filter((t) => t.key !== "channels" || data.channels.length > 0), [data.channels.length]);
  const activeTab: ShellTab = visibleTabs.some((t) => t.key === tab) ? tab : "bots";
  const cockpitTab: CockpitTab = isCockpitTab(activeTab) ? activeTab : "bots";
  const list = lists[cockpitTab];
  const currentId = list.some((item) => item.id === selected[cockpitTab]) ? selected[cockpitTab] : list[0]?.id;
  const meta = visibleTabs.find((t) => t.key === activeTab) ?? SHELL_TABS[0];

  const pick = (id: string) => {
    setSelected((s) => ({ ...s, [cockpitTab]: id }));
    if (initialTab || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", activeTab); url.searchParams.set("id", id);
    window.history.replaceState(null, "", url);
  };
  const strip = [
    { label: "활성 봇", value: data.bots.filter((b) => b.status === "active").length, dot: STATUS_DOT_CLASS.active, tab: "bots" as CockpitTab, openApprovals: false },
    { label: "온라인 노드", value: data.terminals.filter((t) => t.status === "online").length, dot: STATUS_DOT_CLASS.online, tab: "terminals" as CockpitTab, openApprovals: false },
    { label: "공유 채널", value: data.channels.length, dot: "bg-primary", tab: "channels" as CockpitTab, openApprovals: false },
    { label: "승인 대기", value: data.pendingApprovals.length, dot: data.pendingApprovals.length ? STATUS_DOT_CLASS.paused : STATUS_DOT_CLASS.offline, tab: null, openApprovals: true },
  ] as const;
  const runAction = async (key: string, errorTitle: string, fn: () => Promise<unknown> | unknown) => {
    setBusyAction(key);
    try { return await fn(); } catch (err) { onActionError?.(errorTitle, err); return undefined; } finally { setBusyAction(null); }
  };
  const handleTeamCreated = (team: EnterpriseBotTeam) => {
    setCreatedTeams((curr) => (curr[companyId]?.some((i) => i.id === team.id) ? curr : { ...curr, [companyId]: [...(curr[companyId] ?? []), team] }));
    void queryClient?.invalidateQueries({ queryKey: queryKeys.enterpriseBots.teams(companyId) });
  };
  const handleDeleteTeamAction = async (teamId: string) => {
    const res = await runAction(`delete-team:${teamId}`, "팀 삭제 실패", () => (props.onDeleteTeam ? props.onDeleteTeam(teamId) : companyId ? deleteTeam(companyId, teamId) : Promise.resolve()));
    if (res !== undefined || !onActionError) {
      setDeletedTeamIds((curr) => (curr.includes(teamId) ? curr : [...curr, teamId]));
      setTeamFilter("all"); setConfirmDeleteTeamId(null);
      void queryClient?.invalidateQueries({ queryKey: queryKeys.enterpriseBots.teams(companyId) });
    }
  };
  const handleCopyToken = async () => {
    if (!issuedToken) return;
    try { await navigator.clipboard?.writeText(issuedToken.token); setTokenCopied(true); window.setTimeout(() => setTokenCopied(false), 2000); } catch { /* selectable */ }
  };
  const onDecision = props.onApprovalDecision
    ? (id: string, d: "approve" | "deny", note?: string) => void runAction(`approval:${id}`, "Failed to submit approval decision", () => (note ? props.onApprovalDecision!(id, d, note) : props.onApprovalDecision!(id, d)))
    : undefined;

  return (
    <div data-testid="enterprise-bots-page" className="min-w-0 max-w-full overflow-x-clip space-y-3 tabular-nums">
      {inRouter && !initialTab && <RouterSearchSync onChange={syncFromSearch} />}
      <div className="cockpit-strip grid h-auto w-full grid-cols-2 gap-0 overflow-hidden rounded-xl border border-border bg-card px-0 shadow-xs sm:flex sm:h-10" role="group" aria-label="Enterprise bot telemetry">
        {strip.map((cell) => {
          const isActive = cell.openApprovals ? approvalDrawerOpen : activeTab === cell.tab && !approvalDrawerOpen;
          const disabled = cell.tab === "channels" && data.channels.length === 0;
          return (
            <button key={cell.label} type="button" disabled={disabled} onClick={() => { if (!disabled) { if (cell.openApprovals) setApprovalDrawerOpen(true); else selectTab(cell.tab); } }} className={`cockpit-cell flex-1 min-w-0 cursor-pointer justify-center px-3 py-1.5 sm:py-0 transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${isActive ? "bg-accent text-foreground shadow-[inset_0_-2px_0_var(--primary)]" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"}`}>
              <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${cell.dot}`} />
              <span className="truncate text-[11px] font-semibold uppercase tracking-[0.1em]">{cell.label}</span>
              <b className="ml-0.5 font-mono text-xs font-semibold text-foreground">{cell.value}</b>
            </button>
          );
        })}
      </div>

      <div className="cockpit-toolbar tactile-card min-h-10 h-auto w-full flex-wrap gap-2 py-1.5 rounded-xl border border-border bg-card px-1.5 sm:h-10 sm:flex-nowrap sm:overflow-x-auto sm:py-0">
        <div data-testid="enterprise-bots-tabs" role="group" aria-label="Enterprise bot views" className="flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-border bg-muted/60 p-0.5 sm:shrink-0 sm:flex-nowrap">
          {visibleTabs.map((t) => <button key={t.key} type="button" data-tab={t.key} aria-pressed={activeTab === t.key} onClick={() => selectTab(t.key)} className={TAB_CLASS}><t.icon className="mr-1.5 inline h-3.5 w-3.5 align-[-2px]" aria-hidden />{t.label}</button>)}
        </div>
        {isCockpitTab(activeTab) && (
          <>
            <div className="relative min-w-0 basis-full sm:basis-auto sm:min-w-[160px] sm:flex-1">
              <Search className="pointer-events-none absolute inset-y-0 left-2.5 my-auto h-3.5 w-3.5 text-muted-foreground" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`Search ${meta.key}...`} aria-label="Search enterprise bots" className="h-7 w-full rounded-lg border border-border bg-muted/40 pl-8 pr-3 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:bg-background focus:ring-2 focus:ring-primary/20" />
            </div>
            <button type="button" onClick={() => setAttachOpen(true)} className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-2.5 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90"><Plus className="h-3.5 w-3.5" aria-hidden />커넥터 연결</button>
            <button type="button" onClick={() => { props.onRegisterTerminal?.(); setRegisterTerminalOpen(true); }} className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent"><Monitor className="h-3.5 w-3.5" aria-hidden />터미널 등록</button>
          </>
        )}
      </div>

      {(activeTab === "bots" || activeTab === "terminals") && mergedTeams.length > 0 && (
        <div data-testid="team-filter-bar" role="group" aria-label="팀 필터" className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 py-1.5 text-xs">
          <button type="button" data-team-filter="all" aria-pressed={activeTeamId === "all"} onClick={() => { setTeamFilter("all"); setConfirmDeleteTeamId(null); }} className={TAB_CLASS}>전체 팀</button>
          {mergedTeams.map((t) => <button key={t.id} type="button" data-team-filter={t.id} aria-pressed={activeTeamId === t.id} onClick={() => { setTeamFilter(t.id); setConfirmDeleteTeamId(null); }} className={TAB_CLASS}>{t.name}</button>)}
          {canAdmin && activeTeam && (confirmDeleteTeamId === activeTeam.id ? (
            <span data-delete-team-confirm className="ml-auto inline-flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-destructive">
              <span>"{activeTeam.name}" 삭제할까요?</span>
              <button type="button" onClick={() => setConfirmDeleteTeamId(null)} className={ACTION_BTN_CLASS}>취소</button>
              <button type="button" data-confirm-delete-team disabled={busyAction !== null} onClick={() => void handleDeleteTeamAction(activeTeam.id)} className={DANGER_BTN_CLASS}>삭제 확인</button>
            </span>
          ) : (
            <button type="button" data-delete-team={activeTeam.id} disabled={busyAction !== null} onClick={() => setConfirmDeleteTeamId(activeTeam.id)} className={`${DANGER_BTN_CLASS} ml-auto`}><Trash2 className="h-3 w-3" aria-hidden />팀 삭제</button>
          ))}
        </div>
      )}

      {pairingBanner && <TerminalPairingBanner terminalId={pairingBanner.terminalId} terminalName={pairingBanner.terminalName} oneTimeToken={pairingBanner.oneTimeToken} serverUrl={serverUrl} lastSeenAt={pairedTerminal?.lastHeartbeatAt ?? pairingBanner.lastSeenAt} onDismiss={() => setPairingBanner(null)} />}

      {issuedToken && (
        <div role="status" aria-live="polite" data-issued-token-banner className="tactile-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs dark:border-amber-400/40">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-300"><KeyRound className="h-3.5 w-3.5 shrink-0" aria-hidden /><span>{issuedToken.label}</span></div>
            <p className="text-[11px] text-amber-800/90 dark:text-muted-foreground">{issuedToken.hint}</p>
            <code data-issued-token className="block truncate rounded-md border border-amber-500/30 bg-background px-2.5 py-1 font-mono text-[11px] text-foreground select-all">{issuedToken.token}</code>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button type="button" onClick={() => void handleCopyToken()} className={ACTION_BTN_CLASS}>{tokenCopied ? <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}{tokenCopied ? "복사됨" : "토큰 복사"}</button>
            <button type="button" aria-label="토큰 배너 닫기" onClick={() => { setIssuedToken(null); setTokenCopied(false); }} className={ACTION_BTN_CLASS}><X className="h-3.5 w-3.5" aria-hidden />닫기</button>
          </div>
        </div>
      )}
      {loadError && (
        <div role="alert" className={`${PANEL_CLASS} flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs text-destructive`}>
          <span>엔터프라이즈 봇 로드 실패: {loadError}</span>
          {onRetry && <button type="button" onClick={onRetry} className={ACTION_BTN_CLASS}><RefreshCw className="h-3.5 w-3.5" aria-hidden />다시 시도</button>}
        </div>
      )}

      <EnterpriseTabErrorBoundary resetKey={activeTab}>
        {activeTab === "endpoints" && <BotControlPlaneEndpointsTab companyId={companyId} />}
        {activeTab === "external-channels" && <BotControlPlaneExternalChannelsTab companyId={companyId} />}
        {isCockpitTab(activeTab) && (
          <div className="space-y-3">
            <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,58%)_minmax(0,42%)] xl:items-start">
              <div data-testid="enterprise-bots-list" aria-live="polite" className={`${PANEL_CLASS} min-w-0 p-3`}>
                {isLoading ? (
                  <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">엔터프라이즈 봇 로드 중...</div>
                ) : list.length === 0 ? (
                  <EmptyState icon={meta.icon} message={q ? "검색 결과가 없습니다." : meta.empty} />
                ) : (
                  <div className="grid gap-2.5 grid-cols-1 min-w-0 sm:grid-cols-2 2xl:grid-cols-3">
                    {list.map((item) => {
                      const active = item.id === currentId;
                      const chPending = "members" in item ? data.pendingApprovals.filter((p) => p.channelId === item.id).length : 0;
                      const Icon = "callableBy" in item ? Bot : "ownerId" in item ? Monitor : Hash;
                      return (
                        <button key={item.id} type="button" role="button" aria-label={item.name} data-selected={active || undefined} onClick={() => pick(item.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(item.id); } }} className={`flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-xl border p-3 text-left text-xs transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? "border-primary/50 bg-primary/5 shadow-xs" : "border-border/80 bg-muted/40 hover:border-border hover:bg-card"}`}>
                          <span className="flex w-full min-w-0 items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-2"><Icon className="h-4 w-4 shrink-0 text-primary" aria-hidden /><span className="min-w-0 truncate text-sm font-semibold text-foreground">{item.name}</span></span>
                            {"status" in item ? <StatusPill dot={STATUS_DOT_CLASS[item.status]} tone={statusTone(item.status)}>{item.status}</StatusPill> : chPending > 0 ? <StatusPill dot={STATUS_DOT_CLASS.paused} tone="warn">{chPending} pending</StatusPill> : null}
                          </span>
                          {"callableBy" in item && <span className="flex flex-wrap items-center gap-1.5"><KindTag>{item.kind}</KindTag><SecurityBadge callableBy={item.callableBy} dataScope={item.dataScope} /></span>}
                          {"ownerId" in item && <span className="flex flex-wrap items-center gap-1.5"><KindTag>{item.kind}</KindTag></span>}
                          <span className="mt-auto flex w-full items-center justify-between gap-2 border-t border-border/70 pt-2 text-[11px] text-muted-foreground">
                            {"callableBy" in item && <><span className="truncate">Owner: <span className="font-medium text-foreground">{item.ownerName}</span></span><span className="shrink-0 font-mono">{item.capabilities.length} cap{item.capabilities.length === 1 ? "" : "s"}</span></>}
                            {"ownerId" in item && <><span className="truncate font-medium text-foreground">{item.ownerName}</span><span className="shrink-0 font-mono">{formatRelative(item.lastHeartbeatAt, now)}</span></>}
                            {"members" in item && <><span>{item.members.length} members</span><span>{chPending} approvals</span></>}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <section aria-label={`${meta.label} detail`} className={`${PANEL_CLASS} order-first min-w-0 self-start p-4 xl:order-none`}>
                {activeTab === "bots" && (
                  <BotDetailPanel
                    bot={data.bots.find((b) => b.id === currentId)} canAdmin={canAdmin}
                    pingResult={currentId ? pingResults[currentId] : undefined} extraSamples={currentId ? pingSamples[currentId] : undefined} busyAction={busyAction}
                    onPing={props.onPingBot ? (botId) => void runAction(`ping:${botId}`, "Ping failed", async () => {
                      const res = await props.onPingBot!(botId);
                      if (!res) return;
                      setPingResults((prev) => ({ ...prev, [botId]: res }));
                      const sample: HealthSample = { ts: res.checkedAt ?? new Date().toISOString(), ok: res.ok, rttMs: res.latencyMs ?? null, statusCode: typeof res.status === "number" ? res.status : null, errorRef: res.error ?? null };
                      setPingSamples((prev) => ({ ...prev, [botId]: [...(prev[botId] ?? []), sample].slice(-20) }));
                    }) : undefined}
                    onToggleStatus={props.onUpdateBot ? (bot) => void runAction(`status:${bot.id}`, "Failed to update bot", () => props.onUpdateBot!(bot.id, { status: bot.status === "paused" ? "active" : "paused" })) : undefined}
                    onSaveCapabilities={props.onUpdateBotCapabilities ? (botId, next) => void runAction(`caps:${botId}`, "Failed to save capabilities", () => props.onUpdateBotCapabilities!(botId, next)) : undefined}
                    onRevoke={props.onDeleteBot ? (botId) => void runAction(`delete:${botId}`, "Failed to revoke bot", () => props.onDeleteBot!(botId)) : undefined}
                    onRotateToken={props.onRotateBotToken ? (botId) => void runAction(`rotate:${botId}`, "토큰 재발급 실패", async () => {
                      const res = await props.onRotateBotToken!(botId);
                      if (res?.inboundToken) { setIssuedToken({ label: `Rotated inbound token for ${res.bot?.name ?? botId}`, token: res.inboundToken, hint: "Store this pcp_bot_ token securely now. It will not be shown again." }); setTokenCopied(false); }
                    }) : undefined}
                    onRestoreBot={props.onRestoreBot ? (botId) => void runAction(`restore:${botId}`, "봇 복구 실패", () => props.onRestoreBot!(botId)) : undefined}
                  />
                )}
                {activeTab === "terminals" && <TerminalDetailPanel terminal={data.terminals.find((t) => t.id === currentId)} teams={mergedTeams} viewerId={viewerId} viewerRole={viewerRole} now={now} busyAction={busyAction} onCommand={props.onCommandTerminal ? (id, action) => void runAction(`term:${id}:${action}`, `Terminal ${action} failed`, () => props.onCommandTerminal!(id, action)) : undefined} />}
                {activeTab === "channels" && <ChannelDetailPanel channel={data.channels.find((c) => c.id === currentId)} bots={data.bots} approvals={data.pendingApprovals} auditEntries={auditEntries} busyAction={busyAction} onOpenApprovals={() => setApprovalDrawerOpen(true)} onPreview={props.onPreviewChannelInvoke ? async (req) => (await runAction(`preview:${req.channelId}`, "Dry-run preview failed", () => props.onPreviewChannelInvoke!(req))) as ChannelInvokePreviewResult | undefined : undefined} onDecision={onDecision} />}
              </section>
            </div>
            <BotAuditDrilldownBar entries={auditEntries} bots={data.bots} terminals={data.terminals} />
          </div>
        )}
      </EnterpriseTabErrorBoundary>

      <ApprovalQueueDrawer open={approvalDrawerOpen} approvals={data.pendingApprovals} canAdmin={canAdmin} viewerId={viewerId} busyApprovalId={busyAction?.startsWith("approval:") ? busyAction.slice("approval:".length) : null} now={now} onClose={() => setApprovalDrawerOpen(false)} onDecision={onDecision} />
      {attachOpen && <AttachConnectorModal companyId={companyId} secrets={secrets} teams={mergedTeams} onTeamCreated={handleTeamCreated} busy={busyAction === "create-bot"} onClose={() => setAttachOpen(false)} onSubmit={async (payload) => {
        const created = (await runAction("create-bot", "커넥터 연결 실패", () => props.onCreateBot?.(payload))) as CreateBotResponse | undefined;
        if (created?.inboundToken) { setIssuedToken({ label: `One-time inbound token for ${created.bot?.name ?? payload.name}`, token: created.inboundToken, hint: "Store this pcp_bot_ token securely now. It will not be shown again." }); setTokenCopied(false); }
        setAttachOpen(false);
      }} />}
      {registerTerminalOpen && <RegisterTerminalModal busy={busyAction === "register-terminal"} companyId={companyId} teams={mergedTeams} onTeamCreated={handleTeamCreated} teamsLoadError={teamsLoadError} onRetryTeams={props.onRetryTeams} onClose={() => setRegisterTerminalOpen(false)} onSubmit={async (payload) => {
        const created = (await runAction("register-terminal", "Failed to register terminal", () => props.onRegisterTerminalSubmit?.(payload))) as RegisterTerminalResponse | undefined;
        if (created?.token) setPairingBanner({ terminalId: created.terminal?.id ?? "", terminalName: created.terminal?.name ?? payload.name, oneTimeToken: created.token, lastSeenAt: created.terminal?.lastSeenAt ?? null });
        setRegisterTerminalOpen(false);
      }} />}
    </div>
  );
}
