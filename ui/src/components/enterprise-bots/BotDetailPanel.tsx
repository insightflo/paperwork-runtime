import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Activity, Bot, KeyRound, Lock, Pause, Play, RotateCcw, Trash2 } from "lucide-react";
import type { BotCapabilityMatrixEntry, EnterpriseBotCallableBy, HealthSample, PingBotResponse } from "../../api/enterprise-bots";
import { BotHealthSparkline } from "./BotHealthSparkline";
import { CapabilityMatrix } from "./CapabilityMatrix";
import {
  ACTION_BTN_CLASS, DANGER_BTN_CLASS, FIELD_GRID_CLASS, PRIMARY_BTN_CLASS,
  STATUS_DOT_CLASS, deriveBotDataScope, statusTone, toCapabilityRules,
  type CallableBy, type DataScope, type EnterpriseBot,
} from "./enterprise-bots-view-types";

export function StatusPill({
  children, dot, tone = "neutral",
}: { children: ReactNode; dot: string; tone?: "live" | "warn" | "neutral" }) {
  const toneClass =
    tone === "live"
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/30 dark:bg-emerald-400/10 dark:text-emerald-300"
      : tone === "warn"
        ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-300"
        : "border-border bg-muted/60 text-muted-foreground";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${toneClass}`}>
      <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      {children}
    </span>
  );
}

/** 2-axis security badge: who may call the bot × whose data it can touch. */
export function SecurityBadge({ callableBy, dataScope }: { callableBy: CallableBy; dataScope: DataScope }) {
  return (
    <span
      data-security-badge
      title={`Callable by ${callableBy} · data scope ${dataScope}`}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 font-mono text-[11px] text-primary"
    >
      <Lock className="h-3 w-3" aria-hidden />
      {callableBy} × {dataScope}
    </span>
  );
}

export function KindTag({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-md border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
      {children}
    </span>
  );
}

export function DetailFields({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className={FIELD_GRID_CLASS}>
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="truncate text-foreground">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function DetailSectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">{children}</h3>;
}

export interface BotDetailPanelProps {
  bot?: EnterpriseBot;
  canAdmin: boolean;
  pingResult?: PingBotResponse;
  extraSamples?: HealthSample[];
  busyAction: string | null;
  onPing?: (botId: string) => void;
  onToggleStatus?: (bot: EnterpriseBot) => void;
  onSaveCapabilities?: (botId: string, capabilities: BotCapabilityMatrixEntry[]) => void;
  onRevoke?: (botId: string) => void;
  onRotateToken?: (botId: string) => void;
  onRestoreBot?: (botId: string) => void;
}

export function BotDetailPanel({
  bot, canAdmin, pingResult, extraSamples, busyAction,
  onPing, onToggleStatus, onSaveCapabilities, onRevoke, onRotateToken, onRestoreBot,
}: BotDetailPanelProps) {
  const [confirmRotate, setConfirmRotate] = useState(false);
  const capabilityRules = useMemo(() => (bot ? toCapabilityRules(bot) : []), [bot]);

  useEffect(() => { setConfirmRotate(false); }, [bot?.id]);

  if (!bot) {
    return (
      <div data-testid="enterprise-bot-detail">
        <p className="text-xs text-muted-foreground">Select a bot to inspect its capabilities.</p>
      </div>
    );
  }

  const isPaused = bot.status === "paused";
  const isRevoked = bot.status === "revoked";
  const combinedSamples = [...(bot.healthHistory ?? []), ...(extraSamples ?? [])].slice(-20);
  const effectiveDataScope = deriveBotDataScope(capabilityRules, bot.dataScope);
  const botCallableBy: EnterpriseBotCallableBy = bot.callableBy === "owner" ? "self_only" : bot.callableBy;
  const tokenSecretId = bot.tokenSecretId ?? bot.apiSecretId ?? null;
  const rows: [string, ReactNode][] = [
    ["Kind", <KindTag>{bot.kind}</KindTag>],
    ["Owner", bot.ownerName],
    ["Security", <SecurityBadge callableBy={bot.callableBy} dataScope={effectiveDataScope} />],
  ];
  if (bot.webhookUrl) rows.push(["Webhook", <span className="font-mono text-[11px]">{bot.webhookUrl}</span>]);
  if (bot.agentId) rows.push(["Agent", <span data-agent-id className="font-mono text-[11px]">{bot.agentId}</span>]);
  if (tokenSecretId) rows.push(["Token Secret", <span data-token-secret className="font-mono text-[11px]">{tokenSecretId}</span>]);
  if (bot.lastPingStatus) {
    rows.push([
      "Last Ping",
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span data-last-ping-status className="font-mono text-[11px]">
          {bot.lastPingStatus}{bot.lastPingLatencyMs != null ? ` · ${bot.lastPingLatencyMs}ms` : ""}
        </span>
        <span data-ping-rtt-label className="text-[10px] text-muted-foreground">
          클라이언트 왕복 측정
        </span>
      </span>,
    ]);
  }

  return (
    <div data-testid="enterprise-bot-detail" className="space-y-3.5">
      <div className="flex items-start gap-2.5 border-b border-border pb-3">
        <Bot className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{bot.name}</h2>
        <StatusPill dot={STATUS_DOT_CLASS[bot.status]} tone={statusTone(bot.status)}>{bot.status}</StatusPill>
      </div>
      <DetailFields rows={rows} />
      <p className="rounded-lg border border-border/80 bg-muted/40 px-3 py-2 text-[11px] leading-4 text-muted-foreground">
        Callable by <span className="font-medium text-primary">{bot.callableBy}</span>; reads and writes{" "}
        <span className="font-medium text-primary">{effectiveDataScope}</span> data only.
      </p>
      <div className="flex flex-wrap items-center gap-2" aria-label="Bot actions">
        <button type="button" disabled={!onPing || isRevoked || busyAction !== null} onClick={() => onPing?.(bot.id)} className={ACTION_BTN_CLASS}>
          <Activity className="h-3.5 w-3.5" aria-hidden />Test Ping
        </button>
        <BotHealthSparkline samples={combinedSamples} slots={20} width={112} height={24} />
        <button type="button" disabled={!onToggleStatus || isRevoked || busyAction !== null} onClick={() => onToggleStatus?.(bot)} className={ACTION_BTN_CLASS}>
          {isPaused ? <Play className="h-3.5 w-3.5" aria-hidden /> : <Pause className="h-3.5 w-3.5" aria-hidden />}
          {isPaused ? "Resume" : "Pause"}
        </button>
        {!isRevoked && (
          <button
            type="button"
            data-rotate-token
            disabled={!onRotateToken || busyAction !== null}
            onClick={() => setConfirmRotate((v) => !v)}
            className={ACTION_BTN_CLASS}
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden />인바운드 토큰 재발급
          </button>
        )}
        {isRevoked ? (
          <button
            type="button"
            data-restore-bot
            disabled={!onRestoreBot || busyAction !== null}
            onClick={() => onRestoreBot?.(bot.id)}
            className={PRIMARY_BTN_CLASS}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />봇 복구
          </button>
        ) : (
          <button type="button" disabled={!onRevoke || busyAction !== null} onClick={() => onRevoke?.(bot.id)} className={DANGER_BTN_CLASS}>
            <Trash2 className="h-3.5 w-3.5" aria-hidden />Revoke
          </button>
        )}
      </div>
      {confirmRotate && !isRevoked && (
        <div data-rotate-confirm role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-300">
          <span>새 토큰을 발급하면 기존 인바운드 토큰은 즉시 무효화됩니다.</span>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => setConfirmRotate(false)} className={ACTION_BTN_CLASS}>취소</button>
            <button
              type="button"
              data-confirm-rotate-token
              disabled={busyAction !== null}
              onClick={() => { setConfirmRotate(false); onRotateToken?.(bot.id); }}
              className={PRIMARY_BTN_CLASS}
            >
              재발급 확인
            </button>
          </div>
        </div>
      )}
      {pingResult && (
        <div
          data-ping-result
          aria-live="polite"
          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 font-mono text-[11px] ${
            pingResult.ok
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/30 dark:text-emerald-300"
              : "border-destructive/35 bg-destructive/10 text-destructive"
          }`}
        >
          <span>
            {pingResult.ok
              ? `Ping OK${pingResult.status != null ? ` (${pingResult.status})` : ""}${pingResult.latencyMs != null ? ` · ${pingResult.latencyMs}ms` : ""}`
              : `Ping failed: ${pingResult.error ?? pingResult.status ?? "unreachable"}`}
          </span>
          <span data-ping-rtt-label className="font-sans text-[10px] text-muted-foreground">
            클라이언트 왕복 측정 (RTT 추정)
          </span>
        </div>
      )}
      <CapabilityMatrix
        capabilities={capabilityRules}
        botCallableBy={botCallableBy}
        canAdmin={canAdmin && !isRevoked}
        saving={busyAction === `caps:${bot.id}`}
        onSave={(next) => onSaveCapabilities?.(bot.id, next)}
      />
    </div>
  );
}
