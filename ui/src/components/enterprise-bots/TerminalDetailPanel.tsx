import type { ReactNode } from "react";
import { Ban, Lock, Monitor, Play, Square } from "lucide-react";
import type { BotTerminalAction, EnterpriseBotTeam } from "../../api/enterprise-bots";
import { DetailFields, KindTag, StatusPill } from "./BotDetailPanel";
import { TerminalTelemetryCard } from "./TerminalTelemetryCard";
import {
  ACTION_BTN_CLASS,
  DANGER_BTN_CLASS,
  STATUS_DOT_CLASS,
  execPolicy,
  formatRelative,
  statusTone,
  type ClientTerminal,
  type ViewerRole,
} from "./enterprise-bots-view-types";

export const WORKER_NODE_EXEC_OWNER_ONLY_REASON =
  "워커 노드 원격 실행은 팀 멤버십 스키마 연동 전까지 소유자만 가능합니다";

/** Server-aligned terminal Exec policy (frozen `bot-governance.ts` 0-migration rule). */
export function canExecTerminal(
  terminal: ClientTerminal,
  viewerId: string,
  viewerRole: ViewerRole,
): { enabled: boolean; reason: string | null } {
  if (terminal.kind === "worker_node") {
    return viewerRole === "owner"
      ? { enabled: true, reason: null }
      : { enabled: false, reason: WORKER_NODE_EXEC_OWNER_ONLY_REASON };
  }
  return execPolicy(terminal, viewerId);
}

export interface TerminalDetailPanelProps {
  terminal?: ClientTerminal & { teamId?: string | null; teamName?: string | null };
  teams?: EnterpriseBotTeam[];
  teamName?: string | null;
  viewerId: string;
  viewerRole: ViewerRole;
  now: number;
  busyAction: string | null;
  onCommand?: (terminalId: string, action: BotTerminalAction) => void;
}

export function TerminalDetailPanel({
  terminal,
  teams,
  teamName,
  viewerId,
  viewerRole,
  now,
  busyAction,
  onCommand,
}: TerminalDetailPanelProps) {
  if (!terminal) {
    return (
      <div data-testid="enterprise-terminal-detail">
        <p className="text-xs text-muted-foreground">Select a terminal to inspect heartbeat and actions.</p>
      </div>
    );
  }
  const exec = canExecTerminal(terminal, viewerId, viewerRole);
  const isOwner = Boolean(viewerId) && terminal.ownerId === viewerId;
  const isRevoked = terminal.status === "revoked";
  const resolvedTeam =
    teamName ??
    terminal.teamName ??
    teams?.find((t) => t.id === terminal.teamId)?.name ??
    terminal.teamId ??
    (terminal.kind === "worker_node" ? terminal.ownerName : null);

  const detailRows: [string, ReactNode][] = [
    ["Kind", <KindTag>{terminal.kind}</KindTag>],
    ["Owner", terminal.ownerName],
    ...(resolvedTeam
      ? ([
          [
            "Team",
            <span
              data-team-badge
              className="inline-flex items-center gap-1 rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-primary"
            >
              {resolvedTeam}
            </span>,
          ],
        ] as [string, ReactNode][])
      : []),
    [
      "Last heartbeat",
      <span className="font-mono" title={terminal.lastHeartbeatAt ?? undefined}>
        {formatRelative(terminal.lastHeartbeatAt, now)}
      </span>,
    ],
    ["You", `${viewerRole}${isOwner ? " · owner" : ""}`],
  ];

  return (
    <div data-testid="enterprise-terminal-detail" className="space-y-3.5">
      <div className="flex items-start gap-2.5 border-b border-border pb-3">
        <Monitor className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{terminal.name}</h2>
        {resolvedTeam && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-foreground">
            {resolvedTeam}
          </span>
        )}
        <StatusPill dot={STATUS_DOT_CLASS[terminal.status]} tone={statusTone(terminal.status)}>
          {terminal.status}
        </StatusPill>
      </div>
      <DetailFields rows={detailRows} />
      <TerminalTelemetryCard
        telemetry={{
          transport: terminal.transport ?? "outbound_wss",
          os: terminal.telemetry?.os ?? null,
          arch: terminal.telemetry?.arch ?? null,
          daemonVersion: terminal.telemetry?.daemonVersion ?? null,
          rttMs: terminal.telemetry?.lastRttMs ?? null,
          cpuPercent: terminal.telemetry?.cpuPct ?? null,
          memoryMb: terminal.telemetry?.memRssMb ?? null,
          lastHeartbeatAt: terminal.lastHeartbeatAt,
          samples: terminal.healthHistory ?? [],
        }}
        now={now}
      />
      <div className="flex flex-wrap gap-2" aria-label="Terminal actions">
        <button
          type="button"
          disabled={!exec.enabled || isRevoked || busyAction !== null}
          onClick={() => onCommand?.(terminal.id, "exec")}
          title={exec.reason ?? "Run a command on this terminal"}
          aria-description={exec.reason ?? undefined}
          data-exec-blocked={!exec.enabled || undefined}
          className={ACTION_BTN_CLASS}
        >
          <Play className="h-3.5 w-3.5" aria-hidden />
          Exec
          {!exec.enabled && <Lock className="h-3 w-3" aria-hidden />}
        </button>
        <button
          type="button"
          disabled={isRevoked || busyAction !== null}
          onClick={() => onCommand?.(terminal.id, "stop")}
          title="Stop the running session on this terminal"
          className={ACTION_BTN_CLASS}
        >
          <Square className="h-3.5 w-3.5" aria-hidden />
          Stop
        </button>
        <button
          type="button"
          disabled={isRevoked || busyAction !== null}
          onClick={() => onCommand?.(terminal.id, "revoke")}
          title="Revoke this terminal's access"
          className={DANGER_BTN_CLASS}
        >
          <Ban className="h-3.5 w-3.5" aria-hidden />
          Revoke
        </button>
      </div>
      {!exec.enabled && (
        <p
          role="note"
          className="flex gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-[11px] leading-4 text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-300"
        >
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          {exec.reason}
        </p>
      )}
    </div>
  );
}
