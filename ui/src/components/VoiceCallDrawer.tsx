import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Mic, MicOff, PhoneCall, PhoneOff, Radio, Settings2, X } from "lucide-react";
import { ApiError } from "../api/client";
import { voiceRealtimeApi, type VoiceSessionRecord } from "../api/voiceRealtime";
import { createBrowserVoiceRoomTransport, type VoiceRoomTransport, type VoiceTransportState } from "../lib/voice-room-transport";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

export interface VoiceCallDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  channelId: string;
  threadId: string;
  agentId?: string | null;
  threadTitle?: string;
  onSessionCompleted?: () => void;
  transport?: VoiceRoomTransport;
}

const INITIAL_TRANSPORT: VoiceTransportState = { phase: "idle", muted: false, message: "" };
const BADGE = "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium";
const BADGE_LIVE = "border-[color:var(--pw-token-success)] bg-[var(--pw-token-success-soft)] text-[color:var(--pw-token-success-text)]";
const BADGE_WARN = "border-[color:var(--pw-token-warning)] bg-[var(--pw-token-warning-soft)] text-[color:var(--pw-token-warning-text)]";
const BADGE_MUTED = "border-border bg-muted text-muted-foreground";
const SUMMARY_FIELD = "min-h-24 w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35";

const formatDuration = (totalSec: number) => {
  const safe = Math.max(0, Math.floor(totalSec));
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`;
};

const isUnconfiguredError = (err: unknown): boolean => {
  const status = err instanceof ApiError ? err.status : typeof err === "object" && err !== null ? (err as { status?: unknown }).status : null;
  return status === 400 || (err instanceof Error && /not enabled|not configured|credentials/i.test(err.message));
};

const errMsg = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

export function VoiceCallDrawer({
  open, onOpenChange, companyId, channelId, threadId, agentId, threadTitle, onSessionCompleted, transport,
}: VoiceCallDrawerProps) {
  const uid = useId();
  const fallbackTransportRef = useRef<VoiceRoomTransport | null>(null);
  const activeTransport = transport ?? (fallbackTransportRef.current ??= createBrowserVoiceRoomTransport());
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const startedAtMsRef = useRef<number>(0);

  const [session, setSession] = useState<VoiceSessionRecord | null>(null);
  const [transportState, setTransportState] = useState<VoiceTransportState>(INITIAL_TRANSPORT);
  const [muted, setMuted] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState<"start" | "end" | "mute" | null>(null);
  const [unconfigured, setUnconfigured] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => activeTransport.onStateChange((next) => { setTransportState(next); setMuted(next.muted); }), [activeTransport]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy !== null) return;
      e.preventDefault();
      if (session) void activeTransport.disconnect().catch(() => undefined);
      onOpenChange(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => { window.removeEventListener("keydown", onKeyDown); previousFocusRef.current?.focus(); };
  }, [open, busy, session, activeTransport, onOpenChange]);

  useEffect(() => {
    if (!open || !session) return;
    const timer = window.setInterval(() => setElapsedSec((prev) => prev + 1), 1000);
    return () => window.clearInterval(timer);
  }, [open, session]);

  useEffect(() => {
    if (open) return;
    setSession(null); setTransportState(INITIAL_TRANSPORT); setMuted(false);
    setElapsedSec(0); setSummary(""); setBusy(null); setUnconfigured(false); setError(null);
  }, [open]);

  if (!open) return null;

  const handleClose = () => {
    if (busy !== null) return;
    if (session) void activeTransport.disconnect().catch(() => undefined);
    onOpenChange(false);
  };

  const handleStart = async () => {
    setBusy("start"); setError(null); setUnconfigured(false);
    try {
      const payload = agentId ? { channelId, threadId, agentId } : { channelId, threadId };
      const created = await voiceRealtimeApi.createSession(companyId, payload);
      await activeTransport.connect({ roomUrl: created.roomUrl, token: created.participantToken });
      startedAtMsRef.current = Date.now();
      setSession(created.session); setElapsedSec(0); setMuted(false);
    } catch (err) {
      if (isUnconfiguredError(err)) setUnconfigured(true);
      else setError(errMsg(err, "음성 통화를 시작하지 못했습니다."));
    } finally { setBusy(null); }
  };

  const handleToggleMute = async () => {
    if (!session || busy !== null) return;
    const nextMuted = !muted;
    setBusy("mute"); setError(null);
    try { await activeTransport.setMuted(nextMuted); setMuted(nextMuted); }
    catch (err) { setError(errMsg(err, "음소거 전환에 실패했습니다.")); }
    finally { setBusy(null); }
  };

  const handleEndCall = async () => {
    if (!session || busy !== null) return;
    setBusy("end"); setError(null);
    const durationSec = Math.max(elapsedSec, Math.floor((Date.now() - startedAtMsRef.current) / 1000));
    try {
      await activeTransport.disconnect().catch(() => undefined);
      await voiceRealtimeApi.completeSession(companyId, session.id, {
        status: "completed", durationSec, summaryMarkdown: summary.trim() || null,
      });
      setSession(null); setSummary(""); setElapsedSec(0);
      onSessionCompleted?.();
      onOpenChange(false);
    } catch (err) { setError(errMsg(err, "통화 종료 및 요약 저장에 실패했습니다.")); }
    finally { setBusy(null); }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/45" onClick={(e) => { if (e.target === e.currentTarget) handleClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={`${uid}-title`} aria-describedby={`${uid}-desc`} data-testid="voice-call-drawer" className="flex h-dvh w-full max-w-md flex-col border-l border-border bg-card text-card-foreground shadow-xl">
        <header className="flex items-start justify-between gap-3 border-b border-border bg-muted/40 px-4 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <PhoneCall className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <h2 id={`${uid}-title`} className="truncate text-sm font-semibold text-foreground">실시간 음성 통화</h2>
            </div>
            <p id={`${uid}-desc`} className="mt-0.5 truncate text-xs text-muted-foreground">{threadTitle ? `${threadTitle} · 스레드 연동 음성 세션` : "현재 스레드와 연동된 실시간 음성 통화"}</p>
          </div>
          <Button ref={closeBtnRef} type="button" variant="ghost" size="icon-sm" aria-label="음성 통화 창 닫기" disabled={busy !== null} onClick={handleClose}><X className="size-4" aria-hidden="true" /></Button>
        </header>
        <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
          {unconfigured && (
            <div data-testid="voice-call-unconfigured" role="alert" className="rounded-xl border border-[color:var(--pw-token-warning)] bg-[var(--pw-token-warning-soft)] p-3.5 text-xs text-[color:var(--pw-token-warning-text)]">
              <div className="flex items-start gap-2">
                <Settings2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <div className="min-w-0 space-y-2">
                  <p className="font-medium leading-relaxed">외부 채널 설정에서 LiveKit · OpenAI Realtime 키를 먼저 입력해 주세요</p>
                  <a href="/bots?tab=external-channels" data-testid="voice-call-config-cta" className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">외부 채널 설정으로 이동<ArrowUpRight className="size-3.5" aria-hidden="true" /></a>
                </div>
              </div>
            </div>
          )}
          {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}
          {!session ? (
            <div className="rounded-xl border border-border bg-muted/35 p-4">
              <p className="text-xs leading-relaxed text-muted-foreground">통화를 시작하면 현재 스레드에 연결된 음성 방과 단기 참가자 토큰이 발급되며, 종료 시 요약을 스레드 타임라인에 바로 기록할 수 있습니다.</p>
              <Button type="button" data-testid="voice-call-start" className="mt-4 w-full bg-primary text-primary-foreground hover:bg-primary/90" disabled={busy !== null} onClick={() => void handleStart()}><PhoneCall className="size-4" aria-hidden="true" />{busy === "start" ? "통화 연결 중..." : "음성 통화 시작"}</Button>
            </div>
          ) : (
            <div className="flex flex-1 flex-col gap-4">
              <div className="rounded-xl border border-border bg-muted/35 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span data-testid="voice-call-room-badge" className={cn(BADGE, transportState.phase === "connected" ? BADGE_LIVE : BADGE_WARN)}><Radio className="size-3" aria-hidden="true" />{session.roomName}</span>
                  <span className={cn(BADGE, BADGE_MUTED)}>{session.model}</span>
                </div>
                <div className="mt-4 flex items-center justify-between gap-3">
                  <div>
                    <p className="text-[11px] font-medium text-muted-foreground">통화 시간</p>
                    <p data-testid="voice-call-timer" aria-label="통화 시간" className="font-mono text-2xl font-semibold tracking-tight text-foreground tabular-nums">{formatDuration(elapsedSec)}</p>
                  </div>
                  <Button type="button" variant={muted ? "secondary" : "outline"} size="sm" data-testid="voice-call-mute" aria-pressed={muted} disabled={busy !== null} onClick={() => void handleToggleMute()}>{muted ? <MicOff className="size-4" aria-hidden="true" /> : <Mic className="size-4" aria-hidden="true" />}{muted ? "음소거 해제" : "음소거"}</Button>
                </div>
                {transportState.message && <p role="status" aria-live="polite" data-testid="voice-call-status" className="mt-3 rounded-lg border border-border bg-card px-2.5 py-2 text-xs text-muted-foreground">{transportState.message}</p>}
              </div>
              <div className="space-y-1.5">
                <label htmlFor={`${uid}-summary`} className="block text-xs font-medium text-foreground">통화 요약 / 메모 (선택)</label>
                <textarea id={`${uid}-summary`} data-testid="voice-call-summary" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="핵심 결정 사항이나 후속 조치를 입력하면 통화 종료 시 스레드 메시지로 저장됩니다." className={SUMMARY_FIELD} />
              </div>
              <Button type="button" variant="destructive" data-testid="voice-call-end" className="mt-auto w-full" disabled={busy !== null} onClick={() => void handleEndCall()}><PhoneOff className="size-4" aria-hidden="true" />{busy === "end" ? "종료 및 저장 중..." : "통화 종료 및 요약 저장"}</Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
