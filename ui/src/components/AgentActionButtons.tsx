import type { MouseEvent } from "react";
import { ExternalLink, Pause, Play, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";

export function RunButton({
  onClick,
  disabled,
  label = "Run now",
  size = "sm",
}: {
  onClick: () => void;
  disabled?: boolean;
  label?: string;
  size?: "sm" | "default";
}) {
  return (
    <Button type="button" aria-label={label} variant="outline" size={size} onClick={onClick} disabled={disabled}>
      <Play className="h-3.5 w-3.5 sm:mr-1" aria-hidden="true" />
      <span className="hidden sm:inline">{label}</span>
    </Button>
  );
}

export function PauseResumeButton({
  isPaused,
  onPause,
  onResume,
  disabled,
  size = "sm",
}: {
  isPaused: boolean;
  onPause: () => void;
  onResume: () => void;
  disabled?: boolean;
  size?: "sm" | "default";
}) {
  const label = isPaused ? "Resume" : "Pause";
  return (
    <Button
      type="button"
      aria-label={label}
      variant="outline"
      size={size}
      onClick={isPaused ? onResume : onPause}
      disabled={disabled}
    >
      {isPaused ? <Play className="h-3.5 w-3.5 sm:mr-1" aria-hidden="true" /> : <Pause className="h-3.5 w-3.5 sm:mr-1" aria-hidden="true" />}
      <span className="hidden sm:inline">{label}</span>
    </Button>
  );
}

export interface AgentRowQuickActionsProps {
  agentName: string;
  status: string;
  canWrite: boolean;
  busy?: boolean;
  liveRunHref?: string;
  onRun?: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onOpenLiveRun?: () => void;
}

function stopNav(event: MouseEvent<HTMLElement>) {
  event.preventDefault();
  event.stopPropagation();
}

export function AgentRowQuickActions({
  agentName,
  status,
  canWrite,
  busy = false,
  liveRunHref,
  onRun,
  onPause,
  onResume,
  onOpenLiveRun,
}: AgentRowQuickActionsProps) {
  const isTerminated = status === "terminated";
  const isPendingApproval = status === "pending_approval";
  const isPaused = status === "paused";
  const showWrite = canWrite && !isTerminated;
  const showLive = Boolean(liveRunHref && onOpenLiveRun);

  if (!showWrite && !showLive) return null;

  return (
    <span className="inline-flex shrink-0 items-center gap-1" onClick={stopNav}>
      {showWrite && onRun && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Run ${agentName}`}
          title={isPendingApproval ? "승인 대기 중" : `${agentName} 실행 / 깨우기`}
          disabled={busy || isPendingApproval}
          onClick={(e) => { stopNav(e); if (canWrite) onRun(); }}
          className="text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Play className="size-3" aria-hidden="true" />
        </Button>
      )}
      {showWrite && (isPaused ? onResume : onPause) && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={isPaused ? `Resume ${agentName}` : `Pause ${agentName}`}
          title={isPendingApproval ? "승인 대기 중" : isPaused ? `${agentName} 재개` : `${agentName} 일시정지`}
          disabled={busy || isPendingApproval}
          onClick={(e) => { stopNav(e); if (canWrite) (isPaused ? onResume : onPause)?.(); }}
          className="text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {isPaused ? <RotateCw className="size-3" aria-hidden="true" /> : <Pause className="size-3" aria-hidden="true" />}
        </Button>
      )}
      {showLive && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Open live run for ${agentName}`}
          title={`${agentName} 실시간 실행 열기`}
          onClick={(e) => { stopNav(e); onOpenLiveRun?.(); }}
          className="text-emerald-700 hover:bg-emerald-500/15 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200"
        >
          <ExternalLink className="size-3" aria-hidden="true" />
        </Button>
      )}
    </span>
  );
}
