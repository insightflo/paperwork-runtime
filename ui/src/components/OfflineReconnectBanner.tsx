import { useEffect, useRef, useState } from "react";
import { RefreshCw, Wifi, WifiOff } from "lucide-react";
import { useLiveConnectionState } from "../context/LiveConnectionContext";
import { cn } from "../lib/utils";

export const LIVE_RECONNECT_EVENT = "paperwork:live-reconnect";

type BannerPhase = "hidden" | "offline" | "reconnecting" | "reconnected";

const RECONNECTED_DISMISS_MS = 3000;
const readNavigatorOnline = () => (typeof navigator === "undefined" ? true : navigator.onLine !== false);

const PHASE_COPY: Record<
  Exclude<BannerPhase, "hidden">,
  { label: string; detail: string; containerClass: string; badgeClass: string }
> = {
  offline: {
    label: "Offline",
    detail: "Connection lost. Live updates are paused until you reconnect.",
    containerClass: "border-b border-destructive/30 border-l-2 border-l-destructive bg-card text-foreground",
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  reconnecting: {
    label: "Reconnecting",
    detail: "Attempting to restore live updates…",
    containerClass: "border-b border-border border-l-2 border-l-[var(--pw-token-warning)] bg-card text-foreground",
    badgeClass: "border-[var(--pw-token-warning)]/30 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]",
  },
  reconnected: {
    label: "Reconnected",
    detail: "Live updates restored.",
    containerClass: "border-b border-border border-l-2 border-l-[var(--pw-token-success)] bg-card text-foreground",
    badgeClass: "border-[var(--pw-token-success)]/30 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  },
};

export function OfflineReconnectBanner({ reconnectedDurationMs = RECONNECTED_DISMISS_MS }: { reconnectedDurationMs?: number }) {
  const connectionState = useLiveConnectionState();
  const [browserOnline, setBrowserOnline] = useState<boolean>(readNavigatorOnline);
  const [showReconnected, setShowReconnected] = useState(false);
  const hasConnectedRef = useRef(connectionState === "connected");
  const hadDropRef = useRef(false);

  useEffect(() => {
    const handleOnline = () => setBrowserOnline(true);
    const handleOffline = () => setBrowserOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  const isOffline = !browserOnline || connectionState === "offline";
  const isReconnecting =
    !isOffline && connectionState === "reconnecting" && (hasConnectedRef.current || hadDropRef.current);

  useEffect(() => {
    if (isOffline || isReconnecting) {
      hadDropRef.current = true;
      setShowReconnected(false);
      return;
    }
    if (connectionState === "connected") {
      hasConnectedRef.current = true;
    }
    if (!hadDropRef.current || connectionState !== "connected") return;
    hadDropRef.current = false;
    setShowReconnected(true);
    const timer = window.setTimeout(() => setShowReconnected(false), reconnectedDurationMs);
    return () => window.clearTimeout(timer);
  }, [connectionState, isOffline, isReconnecting, reconnectedDurationMs]);

  const phase: BannerPhase = isOffline ? "offline" : isReconnecting ? "reconnecting" : showReconnected ? "reconnected" : "hidden";
  const meta = phase === "hidden" ? null : PHASE_COPY[phase];

  const handleRetryNow = () => {
    window.dispatchEvent(new CustomEvent(LIVE_RECONNECT_EVENT));
  };

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="offline-reconnect-banner"
      data-state={phase}
      className={cn(meta ? meta.containerClass : "sr-only")}
    >
      {meta ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs md:px-4">
          <div className="flex min-w-0 items-center gap-2">
            {phase === "offline" ? (
              <WifiOff className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
            ) : phase === "reconnecting" ? (
              <RefreshCw className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none text-[var(--pw-token-warning)]" aria-hidden="true" />
            ) : (
              <Wifi className="size-3.5 shrink-0 text-[var(--pw-token-success)]" aria-hidden="true" />
            )}
            <span className={cn("shrink-0 rounded-sm border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.14em]", meta.badgeClass)}>
              {meta.label}
            </span>
            <span className="min-w-0 truncate text-muted-foreground">{meta.detail}</span>
          </div>
          {phase !== "reconnected" ? (
            <button
              type="button"
              onClick={handleRetryNow}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
              <span>Retry now</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
