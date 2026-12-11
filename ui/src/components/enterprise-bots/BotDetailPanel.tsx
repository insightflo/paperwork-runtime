import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Activity, Bot, KeyRound, Lock, Pause, Play, RotateCcw, Trash2 } from "lucide-react";
import type { BotCapabilityMatrixEntry, EnterpriseBotCallableBy, HealthSample, PingBotResponse } from "../../api/enterprise-bots";
import { BOT_CTA, BOT_DATA_SCOPE_LABELS, BOT_KIND_LABELS, BOT_SCOPE_LABELS } from "../../lib/bot-copy";
import { BotHealthSparkline } from "./BotHealthSparkline";
import { CapabilityMatrix } from "./CapabilityMatrix";
import {
  ACTION_BTN_CLASS, DANGER_BTN_CLASS, FIELD_GRID_CLASS, PRIMARY_BTN_CLASS,
  STATUS_DOT_CLASS, deriveBotDataScope, statusTone, toCapabilityRules,
  type BotStatus, type CallableBy, type DataScope, type EnterpriseBot,
} from "./enterprise-bots-view-types";

const BOT_STATUS_LABELS: Readonly<Record<BotStatus, string>> = {
  active: "활성",
  paused: "일시정지",
  revoked: "폐기됨",
};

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
      <span aria-hidden className={`size-1.5 rounded-full ${dot}`} />
      {children}
    </span>
  );
}

/** 2-axis security badge: who may call the bot × whose data it can touch. */
export function SecurityBadge({ callableBy, dataScope }: { callableBy: CallableBy; dataScope: DataScope }) {
  return (
    <span
      data-security-badge
      title={`호출 권한 ${callableBy} · 데이터 범위 ${dataScope}`}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 font-mono text-[11px] text-primary"
    >
      <Lock className="size-3" aria-hidden />
      {callableBy} × {dataScope}
    </span>
  );
}

export function KindTag({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-md border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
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
  return <h3 className="text-xs font-semibold text-muted-foreground">{children}</h3>;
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
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const capabilityRules = useMemo(() => (bot ? toCapabilityRules(bot) : []), [bot]);

  useEffect(() => { setConfirmRotate(false); setConfirmRevoke(false); }, [bot?.id]);

  if (!bot) {
    return (
      <div data-testid="enterprise-bot-detail">
        <p className="text-xs text-muted-foreground text-pretty">봇을 선택하면 상세 정보와 권한을 확인할 수 있습니다.</p>
      </div>
    );
  }

  const isPaused = bot.status === "paused";
  const isRevoked = bot.status === "revoked";
  const combinedSamples = [...(bot.healthHistory ?? []), ...(extraSamples ?? [])].slice(-20);
  const effectiveDataScope = deriveBotDataScope(capabilityRules, bot.dataScope);
  const botCallableBy: EnterpriseBotCallableBy = bot.callableBy === "owner" ? "self_only" : bot.callableBy;
  const tokenSecretId = bot.tokenSecretId ?? bot.apiSecretId ?? null;
  const linkedAgentName = (bot as EnterpriseBot & { agentName?: string | null }).agentName?.trim() || null;

  const rows: [string, ReactNode][] = [
    ["유형", <KindTag>{BOT_KIND_LABELS[bot.kind] ?? bot.kind}</KindTag>],
    ["소유자", bot.ownerName],
    ["보안 범위", <SecurityBadge callableBy={bot.callableBy} dataScope={effectiveDataScope} />],
  ];
  if (bot.webhookUrl) rows.push(["웹훅", <span className="font-mono text-[11px]">{bot.webhookUrl}</span>]);
  if (bot.lastPingStatus) {
    rows.push([
      "최근 테스트",
      <span className="inline-flex flex-wrap items-center gap-1.5 tabular-nums">
        <span data-last-ping-status className="font-mono text-[11px]">
          {bot.lastPingStatus}{bot.lastPingLatencyMs != null ? ` · ${bot.lastPingLatencyMs}ms` : ""}
        </span>
        <span data-ping-rtt-label className="text-[10px] text-muted-foreground">클라이언트 왕복 측정</span>
      </span>,
    ]);
  }
  const advancedRows: [string, ReactNode][] = [];
  if (bot.agentId) advancedRows.push(["에이전트 ID", <span data-agent-id className="font-mono text-[11px]">{bot.agentId}</span>]);
  if (tokenSecretId) advancedRows.push(["토큰 시크릿", <span data-token-secret className="font-mono text-[11px]">{tokenSecretId}</span>]);

  return (
    <div data-testid="enterprise-bot-detail" className="space-y-3.5 tabular-nums">
      <div className="flex items-start gap-2.5 border-b border-border pb-3">
        <Bot className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
        <div className="min-w-0 flex-1 space-y-0.5">
          <h2 className="truncate text-sm font-semibold text-foreground text-balance">{bot.name}</h2>
          {linkedAgentName && (
            <p data-linked-agent-name className="truncate text-[11px] text-muted-foreground">연결 에이전트: <span className="font-medium text-foreground">{linkedAgentName}</span></p>
          )}
        </div>
        <StatusPill dot={STATUS_DOT_CLASS[bot.status]} tone={statusTone(bot.status)}>{BOT_STATUS_LABELS[bot.status]}</StatusPill>
      </div>
      <DetailFields rows={rows} />
      <p className="rounded-lg border border-border/80 bg-muted/40 px-3 py-2 text-[11px] leading-4 text-muted-foreground text-pretty">
        호출 권한 <span className="font-medium text-primary">{BOT_SCOPE_LABELS[botCallableBy]}</span> · 데이터 접근{" "}
        <span className="font-medium text-primary">{BOT_DATA_SCOPE_LABELS[effectiveDataScope]}</span> 범위만 허용됩니다.
      </p>
      {advancedRows.length > 0 && (
        <details data-advanced-details className="rounded-lg border border-border/80 bg-muted/25 px-3 py-2">
          <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground hover:text-foreground">고급 정보</summary>
          <div className="mt-2 border-t border-border/70 pt-2">
            <DetailFields rows={advancedRows} />
          </div>
        </details>
      )}
      <div className="flex flex-wrap items-center gap-2" aria-label="봇 작업">
        <button type="button" data-ping-bot disabled={!onPing || isRevoked || busyAction !== null} onClick={() => onPing?.(bot.id)} className={ACTION_BTN_CLASS}>
          <Activity className="size-3.5" aria-hidden />연결 테스트
        </button>
        <BotHealthSparkline samples={combinedSamples} slots={20} width={112} height={24} />
        <button type="button" data-toggle-status disabled={!onToggleStatus || isRevoked || busyAction !== null} onClick={() => onToggleStatus?.(bot)} className={ACTION_BTN_CLASS}>
          {isPaused ? <Play className="size-3.5" aria-hidden /> : <Pause className="size-3.5" aria-hidden />}
          {isPaused ? "재개" : "일시정지"}
        </button>
        {!isRevoked && (
          <button type="button" data-rotate-token disabled={!onRotateToken || busyAction !== null} onClick={() => { setConfirmRevoke(false); setConfirmRotate((v) => !v); }} className={ACTION_BTN_CLASS}>
            <KeyRound className="size-3.5" aria-hidden />인바운드 토큰 재발급
          </button>
        )}
        {isRevoked ? (
          <button type="button" data-restore-bot disabled={!onRestoreBot || busyAction !== null} onClick={() => onRestoreBot?.(bot.id)} className={PRIMARY_BTN_CLASS}>
            <RotateCcw className="size-3.5" aria-hidden />봇 복구
          </button>
        ) : (
          <button type="button" data-revoke-bot disabled={!onRevoke || busyAction !== null} onClick={() => { setConfirmRotate(false); setConfirmRevoke((v) => !v); }} className={DANGER_BTN_CLASS}>
            <Trash2 className="size-3.5" aria-hidden />{BOT_CTA.revokeBot}
          </button>
        )}
      </div>
      {confirmRotate && !isRevoked && (
        <div data-rotate-confirm role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-300">
          <span>새 토큰을 발급하면 기존 인바운드 토큰은 즉시 무효화됩니다.</span>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => setConfirmRotate(false)} className={ACTION_BTN_CLASS}>{BOT_CTA.cancel}</button>
            <button type="button" data-confirm-rotate-token disabled={busyAction !== null} onClick={() => { setConfirmRotate(false); onRotateToken?.(bot.id); }} className={PRIMARY_BTN_CLASS}>재발급 확인</button>
          </div>
        </div>
      )}
      {confirmRevoke && !isRevoked && (
        <div data-revoke-confirm role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
          <span>정말 이 봇을 폐기할까요? 폐기하면 즉시 호출이 차단됩니다.</span>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => setConfirmRevoke(false)} className={ACTION_BTN_CLASS}>{BOT_CTA.cancel}</button>
            <button type="button" data-confirm-revoke-bot disabled={busyAction !== null} onClick={() => { setConfirmRevoke(false); onRevoke?.(bot.id); }} className={DANGER_BTN_CLASS}>폐기 확정</button>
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
              ? `연결 정상${pingResult.status != null ? ` (${pingResult.status})` : ""}${pingResult.latencyMs != null ? ` · ${pingResult.latencyMs}ms` : ""}`
              : `연결 실패: ${pingResult.error ?? pingResult.status ?? "응답 없음"}`}
          </span>
          <span data-ping-rtt-label className="font-sans text-[10px] text-muted-foreground">클라이언트 왕복 측정 (RTT 추정)</span>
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
