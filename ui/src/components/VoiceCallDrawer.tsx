import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Mic, MicOff, PhoneCall, PhoneOff, Settings2, X } from "lucide-react";
import { ApiError } from "../api/client";
import { voiceRealtimeApi, type CreateVoiceSessionResult, type VoiceSessionRecord } from "../api/voiceRealtime";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { createBrowserVoiceRoomTransport, type VoiceRoomTransport, type VoiceTransportState } from "../lib/voice-room-transport";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

export interface VoiceCallDrawerProps {
  open: boolean; onOpenChange: (open: boolean) => void; companyId: string; channelId: string;
  threadId: string; agentId?: string | null; threadTitle?: string; onSessionCompleted?: () => void; transport?: VoiceRoomTransport;
}
type VoicePresence = "idle" | "listening" | "thinking" | "speaking";
interface AudioDeviceOption { id: string; label: string }
interface TranscriptEntry { id: string; role: "user" | "agent"; text: string; atSec: number }

const INITIAL_TRANSPORT: VoiceTransportState = { phase: "idle", muted: false, message: "" };
const DEFAULT_DEVICE: AudioDeviceOption = { id: "default", label: "시스템 기본 마이크" };
const WAVE_ENVELOPE = [0.24, 0.34, 0.48, 0.62, 0.44, 0.78, 0.92, 0.68, 0.54, 0.86, 1, 0.76, 0.88, 0.96, 0.7, 0.52, 0.84, 0.9, 0.64, 0.46, 0.72, 0.5, 0.36, 0.24] as const;
const BADGE = "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium";
const BADGE_LIVE = "border-[color:var(--pw-token-success)] bg-[var(--pw-token-success-soft)] text-[color:var(--pw-token-success-text)]";
const BADGE_WARN = "border-[color:var(--pw-token-warning)] bg-[var(--pw-token-warning-soft)] text-[color:var(--pw-token-warning-text)]";
const BADGE_MUTED = "border-border bg-muted text-muted-foreground";
const SUMMARY_FIELD = "mt-2 min-h-20 w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35";
const SELECT_FIELD = "h-9 w-full min-w-0 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35";
const PRESENCE_META: Record<VoicePresence, { label: string; badge: string; bar: string }> = {
  idle: { label: "대기 중", badge: BADGE_MUTED, bar: "bg-muted-foreground/35" },
  listening: { label: "듣는 중", badge: BADGE_LIVE, bar: "bg-[color:var(--pw-token-success)]" },
  thinking: { label: "응답 준비 중", badge: BADGE_WARN, bar: "bg-[color:var(--pw-token-warning)]" },
  speaking: { label: "말하는 중", badge: BADGE_LIVE, bar: "bg-[color:var(--pw-token-success)]" },
};
const UNCONFIGURED_RE = /voice realtime is not enabled|not configured|livekit credentials are not configured/i;
const formatDuration = (sec: number) => `${String(Math.floor(Math.max(0, Math.floor(sec)) / 60)).padStart(2, "0")}:${String(Math.max(0, Math.floor(sec)) % 60).padStart(2, "0")}`;
const isUnconfiguredError = (err: unknown): boolean => {
  const body = err instanceof ApiError ? err.body : typeof err === "object" && err !== null ? (err as { body?: unknown }).body : null;
  return (typeof body === "object" && body !== null && (body as { code?: unknown }).code === "voice_realtime_not_configured") || (err instanceof Error && UNCONFIGURED_RE.test(err.message));
};
const errMsg = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

function derivePresence(session: VoiceSessionRecord | null, state: VoiceTransportState, muted: boolean, busy: string | null): VoicePresence {
  if (busy === "start" || state.phase === "connecting" || /준비|생각|처리|thinking/i.test(state.message)) return "thinking";
  if (!session || state.phase === "disconnected" || state.phase === "error") return "idle";
  if (/말하|응답 중|speaking/i.test(state.message)) return "speaking";
  return !muted && (state.phase === "connected" || state.phase === "ready_fallback") ? "listening" : "idle";
}

function barStyle(presence: VoicePresence, env: number, idx: number, tick: number): { transform: string; opacity: number } {
  if (presence === "idle") return { transform: "scaleY(0.16)", opacity: 0.42 };
  if (presence === "thinking") return { transform: `scaleY(${(0.22 + 0.34 * (0.5 + 0.5 * Math.sin(tick * 0.7 + idx * 0.55))).toFixed(3)})`, opacity: 0.78 };
  const wave = presence === "speaking" ? 0.72 + 0.28 * Math.abs(Math.cos(tick + idx * 0.4)) : 0.52 + 0.48 * Math.abs(Math.sin(tick * 0.8 + idx * 0.45));
  return { transform: `scaleY(${Math.min(1, Math.max(0.2, env * wave)).toFixed(3)})`, opacity: presence === "speaking" ? 0.96 : 0.86 };
}

export function VoiceCallDrawer({
  open, onOpenChange, companyId, channelId, threadId, agentId, threadTitle, onSessionCompleted, transport,
}: VoiceCallDrawerProps) {
  const uid = useId();
  const fallbackTransportRef = useRef<VoiceRoomTransport | null>(null);
  const activeTransport = transport ?? (fallbackTransportRef.current ??= createBrowserVoiceRoomTransport());
  const drawerRef = useRef<HTMLDivElement>(null), closeBtnRef = useRef<HTMLButtonElement>(null);
  const startedAtMsRef = useRef(0), durationRef = useRef(0);
  const sessionRef = useRef<VoiceSessionRecord | null>(null), finalizedIdRef = useRef<string | null>(null);
  const companyIdRef = useRef(companyId), transportRef = useRef(activeTransport);
  companyIdRef.current = companyId; transportRef.current = activeTransport;

  const [session, setSession] = useState<VoiceSessionRecord | null>(null);
  const [transportState, setTransportState] = useState<VoiceTransportState>(INITIAL_TRANSPORT);
  const [muted, setMuted] = useState(false), [elapsedSec, setElapsedSec] = useState(0), [waveTick, setWaveTick] = useState(0);
  const [summary, setSummary] = useState(""), [busy, setBusy] = useState<"start" | "end" | "ending" | "mute" | null>(null);
  const [confirmClose, setConfirmClose] = useState(false), [unconfigured, setUnconfigured] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<AudioDeviceOption[]>([DEFAULT_DEVICE]), [selectedDeviceId, setSelectedDeviceId] = useState("default");
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const presence = derivePresence(session, transportState, muted, busy), presenceMeta = PRESENCE_META[presence];

  const clearActiveSession = () => {
    sessionRef.current = null; durationRef.current = 0; startedAtMsRef.current = 0;
    setSession(null); setSummary(""); setElapsedSec(0); setTranscript([]);
  };
  const appendTurn = (role: "user" | "agent", text: string) => {
    const clean = text.trim();
    if (!clean) return;
    setTranscript((prev) =>
      prev[prev.length - 1]?.text === clean && prev[prev.length - 1]?.role === role
        ? prev
        : [...prev.slice(-19), { id: `${Date.now()}-${prev.length}`, role, text: clean, atSec: durationRef.current }],
    );
  };

  useEffect(() => activeTransport.onStateChange((next) => {
    setTransportState(next); setMuted(next.muted);
    if (next.message && next.phase !== "idle") appendTurn("agent", next.message);
  }), [activeTransport]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const enumerate = typeof navigator !== "undefined" ? navigator.mediaDevices?.enumerateDevices : undefined;
    if (typeof enumerate !== "function") { setDevices([DEFAULT_DEVICE]); return; }
    Promise.resolve().then(() => enumerate.call(navigator.mediaDevices)).then((list) => {
      if (!active || !Array.isArray(list)) return;
      const inputs = list.filter((d) => d && d.kind === "audioinput");
      const next = inputs.length ? inputs.map((d, i) => ({ id: d.deviceId || `mic-${i}`, label: d.label || (i === 0 ? DEFAULT_DEVICE.label : `마이크 ${i + 1}`) })) : [DEFAULT_DEVICE];
      setDevices(next);
      setSelectedDeviceId((prev) => (next.some((d) => d.id === prev) ? prev : next[0]!.id));
    }).catch(() => { if (active) setDevices([DEFAULT_DEVICE]); });
    return () => { active = false; };
  }, [open]);

  const requestClose = () => {
    if (busy !== null) return;
    const cur = sessionRef.current;
    if (cur && finalizedIdRef.current !== cur.id) { setConfirmClose(true); return; }
    onOpenChange(false);
  };
  const confirmCancelAndClose = async () => {
    if (busy !== null) return;
    const cur = sessionRef.current;
    setConfirmClose(false);
    if (cur && finalizedIdRef.current !== cur.id) {
      finalizedIdRef.current = cur.id; setBusy("ending");
      await activeTransport.disconnect().catch(() => undefined);
      await voiceRealtimeApi.completeSession(companyId, cur.id, { status: "cancelled", durationSec: durationRef.current }).catch(() => undefined);
      clearActiveSession(); onSessionCompleted?.(); setBusy(null);
    }
    onOpenChange(false);
  };

  useFocusTrap({ open, containerRef: drawerRef, onClose: requestClose, initialFocusRef: closeBtnRef });

  useEffect(() => {
    if (!open || !session) return;
    const timer = window.setInterval(() => setElapsedSec((prev) => { durationRef.current = prev + 1; return prev + 1; }), 1000);
    return () => window.clearInterval(timer);
  }, [open, session]);
  useEffect(() => {
    if (!open || presence === "idle") return;
    if (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const id = window.setInterval(() => { if (!document.hidden) setWaveTick((t) => (t + 1) % 60); }, 250);
    return () => window.clearInterval(id);
  }, [open, presence]);
  useEffect(() => {
    if (open) return;
    finalizedIdRef.current = null; clearActiveSession();
    setTransportState(INITIAL_TRANSPORT); setMuted(false); setConfirmClose(false); setWaveTick(0); setBusy(null); setUnconfigured(false); setError(null);
  }, [open]);
  useEffect(() => () => {
    const cur = sessionRef.current;
    if (!cur || finalizedIdRef.current === cur.id) return;
    finalizedIdRef.current = cur.id;
    void transportRef.current.disconnect().catch(() => undefined);
    void voiceRealtimeApi.completeSession(companyIdRef.current, cur.id, { status: "cancelled", durationSec: durationRef.current }).catch(() => undefined);
  }, []);

  if (!open) return null;

  const handleStart = async () => {
    setBusy("start"); setError(null); setUnconfigured(false); setConfirmClose(false);
    let created: CreateVoiceSessionResult | null = null;
    try {
      created = await voiceRealtimeApi.createSession(companyId, agentId ? { channelId, threadId, agentId } : { channelId, threadId });
      await activeTransport.connect({ roomUrl: created.roomUrl, token: created.participantToken });
      startedAtMsRef.current = Date.now(); durationRef.current = 0; finalizedIdRef.current = null;
      sessionRef.current = created.session; setSession(created.session); setElapsedSec(0); setMuted(false);
    } catch (err) {
      if (created) {
        finalizedIdRef.current = created.session.id;
        await voiceRealtimeApi.completeSession(companyId, created.session.id, { status: "failed", durationSec: 0 }).catch(() => undefined);
        await activeTransport.disconnect().catch(() => undefined);
      }
      if (isUnconfiguredError(err)) setUnconfigured(true);
      else setError(errMsg(err, "음성 통화를 시작하지 못했습니다."));
    } finally { setBusy(null); }
  };

  const handleToggleMute = async () => {
    if (!session || busy !== null) return;
    const nextMuted = !muted; setBusy("mute"); setError(null);
    try { await activeTransport.setMuted(nextMuted); setMuted(nextMuted); appendTurn("user", nextMuted ? "마이크를 음소거했습니다." : "마이크를 켜고 발화를 재개했습니다."); }
    catch (err) { setError(errMsg(err, "음소거 전환에 실패했습니다.")); } finally { setBusy(null); }
  };
  const handleEndCall = async () => {
    if (!session || busy !== null) return;
    const targetId = session.id; finalizedIdRef.current = targetId; setBusy("end"); setError(null); setConfirmClose(false);
    const durationSec = Math.max(durationRef.current, Math.floor((Date.now() - startedAtMsRef.current) / 1000));
    try {
      await activeTransport.disconnect().catch(() => undefined);
      await voiceRealtimeApi.completeSession(companyId, targetId, { status: "completed", durationSec, summaryMarkdown: summary.trim() || null });
      clearActiveSession(); onSessionCompleted?.(); onOpenChange(false);
    } catch (err) { finalizedIdRef.current = null; setError(errMsg(err, "통화 종료 및 요약 저장에 실패했습니다.")); } finally { setBusy(null); }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/45" onClick={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <div ref={drawerRef} role="dialog" aria-modal="true" aria-labelledby={`${uid}-title`} aria-describedby={`${uid}-desc`} data-testid="voice-call-drawer" className="flex h-dvh w-full max-w-md flex-col border-l border-border bg-card text-card-foreground shadow-xl">
        <header className="flex items-start justify-between gap-3 border-b border-border bg-muted/40 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <PhoneCall className="size-4 shrink-0 text-[color:var(--pw-token-success-text)]" aria-hidden="true" />
              <h2 id={`${uid}-title`} className="truncate text-balance text-sm font-semibold text-foreground">{threadTitle || "실시간 음성 통화"}</h2>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <p id={`${uid}-desc`} className="truncate">{agentId ? "담당 에이전트 음성 세션" : "스레드 실시간 음성 세션"}</p>
              {session && <span data-testid="voice-call-model-chip" className={cn(BADGE, BADGE_MUTED)}>{session.model}</span>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {session && <span data-testid="voice-call-timer" aria-label="통화 시간" className="font-mono text-sm font-semibold text-foreground tabular-nums">{formatDuration(elapsedSec)}</span>}
            <Button ref={closeBtnRef} type="button" variant="ghost" size="icon-sm" aria-label="음성 통화 창 닫기" disabled={busy !== null} onClick={requestClose}><X className="size-4" aria-hidden="true" /></Button>
          </div>
        </header>
        <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
          {confirmClose && (
            <div data-testid="voice-close-confirm" role="alert" className="rounded-xl border border-[color:var(--pw-token-warning)] bg-[var(--pw-token-warning-soft)] p-3 text-xs text-[color:var(--pw-token-warning-text)]">
              <p className="font-medium text-pretty">통화가 진행 중입니다. 종료하고 기록할까요?</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button type="button" variant="destructive" size="sm" data-testid="voice-close-confirm-end" disabled={busy !== null} onClick={() => void confirmCancelAndClose()} className="h-8 text-xs">종료 및 기록</Button>
                <Button type="button" variant="outline" size="sm" data-testid="voice-close-confirm-continue" disabled={busy !== null} onClick={() => setConfirmClose(false)} className="h-8 bg-card text-xs text-foreground">통화 계속</Button>
              </div>
            </div>
          )}
          {unconfigured && (
            <div data-testid="voice-call-unconfigured" role="alert" className="flex items-start gap-2 rounded-xl border border-[color:var(--pw-token-warning)] bg-[var(--pw-token-warning-soft)] p-3 text-xs text-[color:var(--pw-token-warning-text)]">
              <Settings2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 space-y-2">
                <p className="font-medium leading-relaxed text-pretty">외부 채널 설정에서 LiveKit · OpenAI Realtime 키를 먼저 입력해 주세요</p>
                <a href="/bots?tab=external-channels" data-testid="voice-call-config-cta" className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">외부 채널 설정으로 이동<ArrowUpRight className="size-3.5" aria-hidden="true" /></a>
              </div>
            </div>
          )}
          {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}
          <section aria-label="실시간 음성 파형" className="rounded-xl border border-border bg-muted/35 p-3">
            <div className="flex items-center justify-between gap-2">
              <span data-testid="voice-presence-badge" data-presence={presence} className={cn(BADGE, presenceMeta.badge)}>{presenceMeta.label}</span>
              <span className="text-[11px] text-muted-foreground tabular-nums">{session ? (muted ? "마이크 음소거" : "실시간 입력 활성") : "통화 준비"}</span>
            </div>
            <div data-testid="voice-waveform" aria-hidden="true" className="mt-2.5 flex h-14 items-center justify-between gap-1 rounded-lg border border-border bg-background/85 px-3 py-2">
              {WAVE_ENVELOPE.map((env, idx) => <span key={idx} data-testid="voice-waveform-bar" className={cn("h-full w-1 origin-center rounded-full transition-[transform,opacity] duration-150 motion-reduce:transition-none motion-reduce:animate-none", presenceMeta.bar)} style={barStyle(presence, env, idx, waveTick)} />)}
            </div>
            {transportState.message && <p role="status" aria-live="polite" data-testid="voice-call-status" className="mt-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-muted-foreground">{transportState.message}</p>}
          </section>
          <div className="space-y-1">
            <label htmlFor={`${uid}-mic`} className="block text-[11px] font-medium text-muted-foreground">입력 마이크</label>
            <select id={`${uid}-mic`} data-testid="voice-audio-input-select" value={selectedDeviceId} onChange={(e) => setSelectedDeviceId(e.target.value)} className={SELECT_FIELD}>{devices.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}</select>
          </div>
          {!session ? (
            <div className="rounded-xl border border-border bg-muted/25 p-3.5">
              <p className="text-xs leading-relaxed text-pretty text-muted-foreground">통화를 시작하면 현재 스레드와 연동된 실시간 음성 방이 열리며, 종료 시 핵심 요약이 타임라인에 자동 기록됩니다.</p>
              <Button type="button" data-testid="voice-call-start" className="mt-3 min-h-11 w-full bg-primary text-primary-foreground hover:bg-primary/90" disabled={busy !== null} onClick={() => void handleStart()}><PhoneCall className="size-4" aria-hidden="true" />{busy === "start" ? "통화 연결 중..." : "음성 통화 시작"}</Button>
            </div>
          ) : (
            <div className="flex flex-1 flex-col gap-3">
              <Button type="button" variant={muted ? "secondary" : "outline"} data-testid="voice-call-mute" aria-pressed={muted} disabled={busy !== null} onClick={() => void handleToggleMute()} className="min-h-11 w-full text-xs font-medium">{muted ? <MicOff className="size-4" aria-hidden="true" /> : <Mic className="size-4" aria-hidden="true" />}{muted ? "음소거 해제" : "음소거 · 끼어들기"}</Button>
              <section data-testid="voice-transcript-dock" aria-label="실시간 대화 기록" className="flex min-h-28 flex-1 flex-col rounded-xl border border-border bg-muted/25 p-3">
                <div className="flex items-center justify-between gap-2 pb-2"><h3 className="text-xs font-semibold text-foreground">실시간 대화 기록</h3><span className="text-[11px] text-muted-foreground tabular-nums">{transcript.length}건</span></div>
                <div role="log" aria-live="polite" className="flex-1 space-y-1.5 overflow-y-auto text-xs">
                  {transcript.length === 0 ? <p data-testid="voice-transcript-empty" className="text-pretty text-muted-foreground">오디오가 연결되면 사용자와 에이전트의 실시간 대화 기록이 여기에 표시됩니다.</p> : transcript.map((item) => (
                    <div key={item.id} data-testid={`voice-transcript-entry-${item.role}`} className={cn("rounded-lg border px-2.5 py-1.5", item.role === "user" ? "border-[color:var(--pw-token-success)]/40 bg-[var(--pw-token-success-soft)] text-foreground" : "border-border bg-card text-foreground")}>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums"><span className="font-medium text-foreground">{item.role === "user" ? "나" : "에이전트"}</span><span>{formatDuration(item.atSec)}</span></div>
                      <p className="mt-0.5 text-pretty">{item.text}</p>
                    </div>
                  ))}
                </div>
              </section>
              <div data-testid="voice-auto-summary-cue" className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
                <p className="font-medium text-foreground">자동 요약 저장 예정</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">통화 종료 시 대화 요약이 스레드에 자동 기록됩니다.</p>
                <details data-testid="voice-optional-notes" className="mt-1.5"><summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">추가 메모 남기기 (선택)</summary><textarea id={`${uid}-summary`} data-testid="voice-call-summary" aria-label="추가 메모" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="꼭 남길 결정 사항이나 후속 조치가 있으면 입력하세요." className={SUMMARY_FIELD} /></details>
              </div>
              <Button type="button" variant="destructive" data-testid="voice-call-end" className="min-h-11 w-full" disabled={busy !== null} onClick={() => void handleEndCall()}><PhoneOff className="size-4" aria-hidden="true" />{busy === "end" || busy === "ending" ? "종료 및 저장 중..." : "통화 종료 및 기록"}</Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
