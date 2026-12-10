import { Ban, Lock, Monitor, Play, Square } from "lucide-react";
import type { BotTerminalAction } from "../../api/enterprise-bots";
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

export interface TerminalDetailPanelProps {
  terminal?: ClientTerminal;
  viewerId: string;
  viewerRole: ViewerRole;
  now: number;
  busyAction: string | null;
  onCommand?: (terminalId: string, action: BotTerminalAction) => void;
}

export function TerminalDetailPanel({
  terminal,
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
  const exec = execPolicy(terminal, viewerId);
  const isOwner = Boolean(viewerId) && terminal.ownerId === viewerId;
  const isRevoked = terminal.status === "revoked";

  return (
    <div data-testid="enterprise-terminal-detail" className="space-y-3.5">
      <div className="flex items-start gap-2.5 border-b border-border pb-3">
        <Monitor className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{terminal.name}</h2>
        <StatusPill dot={STATUS_DOT_CLASS[terminal.status]} tone={statusTone(terminal.status)}>
          {terminal.status}
        </StatusPill>
      </div>
      <DetailFields
        rows={[
          ["Kind", <KindTag>{terminal.kind}</KindTag>],
          ["Owner", terminal.ownerName],
          [
            "Last heartbeat",
            <span className="font-mono" title={terminal.lastHeartbeatAt ?? undefined}>
              {formatRelative(terminal.lastHeartbeatAt, now)}
            </span>,
          ],
          ["You", `${viewerRole}${isOwner ? " · owner" : ""}`],
        ]}
      />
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
