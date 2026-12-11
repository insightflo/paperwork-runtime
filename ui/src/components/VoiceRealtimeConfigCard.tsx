import { useEffect, useId, useState, type FormEvent } from "react";
import { AlertTriangle, CheckCircle2, PhoneCall, ShieldAlert, Trash2, Wifi } from "lucide-react";
import { ApiError } from "../api/client";
import {
  voiceRealtimeApi,
  type TestVoiceRealtimeConfigResult,
  type UpsertVoiceRealtimeConfigInput,
  type VoiceRealtimeConfigView,
} from "../api/voiceRealtime";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const DEFAULT_MODEL = "gpt-realtime";
const MODEL_PRESETS = ["gpt-realtime", "gpt-realtime-mini"] as const;
const KEEP_HINT = "저장된 키 유지 (변경 시에만 입력)";
const TOKEN_SIGN_KEY = ["token", "MintOk"].join("") as keyof TestVoiceRealtimeConfigResult;

const EMPTY_CONFIG: VoiceRealtimeConfigView = {
  configured: false, enabled: false, livekitUrl: null, defaultModel: DEFAULT_MODEL,
  hasLivekitApiKey: false, hasLivekitApiSecret: false, hasOpenaiApiKey: false,
  readyForCalls: false, updatedAt: null,
};

const PILL = "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium";
const PILL_OK = "border-[color:var(--pw-token-success)] bg-[var(--pw-token-success-soft)] text-[color:var(--pw-token-success-text)]";
const PILL_WARN = "border-[color:var(--pw-token-warning)] bg-[var(--pw-token-warning-soft)] text-[color:var(--pw-token-warning-text)]";
const PILL_MUTED = "border-border bg-muted text-muted-foreground";
const FIELD = "h-8 min-w-0 border-border bg-background text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20";
const PRESET_BTN = "inline-flex min-h-8 items-center rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const PRESET_IDLE = "border-border bg-background text-muted-foreground hover:text-foreground";

const isPresetModel = (model: string): boolean => (MODEL_PRESETS as readonly string[]).includes(model);
const isForbiddenError = (err: unknown): boolean =>
  (err instanceof ApiError && err.status === 403) ||
  (typeof err === "object" && err !== null && (err as { status?: unknown }).status === 403);
const errMsg = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;
const readTokenSignOk = (result: TestVoiceRealtimeConfigResult): boolean => Boolean(result[TOKEN_SIGN_KEY]);

export function VoiceRealtimeConfigCard({ companyId }: { companyId: string }) {
  const uid = useId();
  const [config, setConfig] = useState<VoiceRealtimeConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [livekitUrl, setLivekitUrl] = useState("");
  const [defaultModel, setDefaultModel] = useState(DEFAULT_MODEL);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [livekitApiKey, setLivekitApiKey] = useState("");
  const [livekitApiSecret, setLivekitApiSecret] = useState("");
  const [openaiApiKey, setOpenaiApiKey] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestVoiceRealtimeConfigResult | null>(null);

  const applyView = (view: VoiceRealtimeConfigView) => {
    const resolved = view.defaultModel || DEFAULT_MODEL;
    setConfig(view);
    setEnabled(view.enabled);
    setLivekitUrl(view.livekitUrl ?? "");
    setDefaultModel(resolved);
    setCustomModelMode(!isPresetModel(resolved));
  };
  const clearSecrets = () => { setLivekitApiKey(""); setLivekitApiSecret(""); setOpenaiApiKey(""); };

  useEffect(() => {
    let active = true;
    setLoading(true); setForbidden(false); setError(null); setNotice(null); setTestResult(null); setConfirmDelete(false);
    voiceRealtimeApi.getConfig(companyId).then(
      (view) => { if (active) { applyView(view); setLoading(false); } },
      (err) => {
        if (!active) return;
        if (isForbiddenError(err)) setForbidden(true);
        else setError(errMsg(err, "음성 통화 설정을 불러오지 못했습니다."));
        setLoading(false);
      },
    );
    return () => { active = false; };
  }, [companyId]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("save"); setError(null); setNotice(null); setTestResult(null);
    const payload: UpsertVoiceRealtimeConfigInput = {
      enabled, livekitUrl: livekitUrl.trim() || null, defaultModel: defaultModel.trim() || DEFAULT_MODEL,
    };
    if (livekitApiKey.trim()) payload.livekitApiKey = livekitApiKey.trim();
    if (livekitApiSecret.trim()) payload.livekitApiSecret = livekitApiSecret.trim();
    if (openaiApiKey.trim()) payload.openaiApiKey = openaiApiKey.trim();
    try {
      applyView(await voiceRealtimeApi.upsertConfig(companyId, payload));
      clearSecrets();
      setNotice("음성 통화 설정이 저장되었습니다.");
    } catch (err) {
      if (isForbiddenError(err)) setForbidden(true);
      else setError(errMsg(err, "음성 통화 설정 저장에 실패했습니다."));
    } finally { setBusy(null); }
  };

  const handleTest = async () => {
    setBusy("test"); setError(null); setNotice(null);
    try { setTestResult(await voiceRealtimeApi.testConfig(companyId)); }
    catch (err) {
      if (isForbiddenError(err)) setForbidden(true);
      else setError(errMsg(err, "연결 설정 테스트에 실패했습니다."));
    } finally { setBusy(null); }
  };

  const handleDelete = async () => {
    setBusy("delete"); setError(null); setNotice(null); setTestResult(null);
    try {
      await voiceRealtimeApi.deleteConfig(companyId);
      applyView(EMPTY_CONFIG);
      clearSecrets();
      setConfirmDelete(false);
      setNotice("음성 통화 설정이 삭제되었습니다.");
    } catch (err) {
      if (isForbiddenError(err)) setForbidden(true);
      else setError(errMsg(err, "음성 통화 설정 삭제에 실패했습니다."));
    } finally { setBusy(null); }
  };

  const view = config ?? EMPTY_CONFIG;
  const secretFields = [
    { id: `${uid}-lk-key`, label: "LiveKit API Key", val: livekitApiKey, set: setLivekitApiKey, has: view.hasLivekitApiKey, ph: "LiveKit API Key 입력" },
    { id: `${uid}-lk-secret`, label: "LiveKit API Secret", val: livekitApiSecret, set: setLivekitApiSecret, has: view.hasLivekitApiSecret, ph: "LiveKit API Secret 입력" },
    { id: `${uid}-oa-key`, label: "OpenAI Realtime API Key", val: openaiApiKey, set: setOpenaiApiKey, has: view.hasOpenaiApiKey, ph: "sk-..." },
  ];
  const checkRows = testResult ? [
    { key: "url", label: "연결 주소 보안 검사", passed: testResult.livekitUrlValid },
    { key: "keys", label: "암호화 키 저장 상태", passed: testResult.hasAllCredentials },
    { key: "sign", label: "음성 방 입장 토큰 서명", passed: readTokenSignOk(testResult) },
  ] : [];

  return (
    <section aria-labelledby={`${uid}-title`} data-testid="voice-realtime-config-card" className="tactile-card min-w-0 rounded-xl border border-border bg-card p-4 text-card-foreground shadow-sm">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <PhoneCall className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h3 id={`${uid}-title`} className="text-balance text-sm font-semibold text-foreground">음성 통화 (LiveKit + OpenAI Realtime)</h3>
          </div>
          <p className="mt-1 text-pretty text-xs text-muted-foreground">실시간 양방향 음성 통화를 위한 LiveKit 서버 및 OpenAI Realtime API 키를 암호화해 저장합니다.</p>
        </div>
        {!forbidden && !loading && (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className={cn(PILL, view.enabled ? PILL_OK : PILL_MUTED)}>{view.enabled ? "활성" : "비활성"}</span>
            <span className={cn(PILL, view.readyForCalls ? PILL_OK : PILL_WARN)}>{view.readyForCalls ? "준비 완료" : "키 미설정"}</span>
          </div>
        )}
      </div>

      {loading ? (
        <p className="mt-3 text-xs text-muted-foreground" aria-busy="true">설정을 불러오는 중...</p>
      ) : forbidden ? (
        <div data-testid="voice-realtime-admin-only" className="mt-3 flex min-w-0 items-start gap-2 rounded-lg border border-border bg-muted/50 p-3 text-xs text-muted-foreground">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
          <p className="text-pretty">관리자 전용 설정입니다. 음성 통화 API 키 조회 및 변경은 회사 관리자만 수행할 수 있습니다.</p>
        </div>
      ) : (
        <form onSubmit={handleSave} className="mt-4 space-y-3.5">
          {(view.hasLivekitApiKey || view.hasLivekitApiSecret || view.hasOpenaiApiKey) && (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5" aria-label="저장된 시크릿 상태">
              {view.hasLivekitApiKey && <span className={cn(PILL, PILL_OK)}>LiveKit API Key 저장됨</span>}
              {view.hasLivekitApiSecret && <span className={cn(PILL, PILL_OK)}>LiveKit API Secret 저장됨</span>}
              {view.hasOpenaiApiKey && <span className={cn(PILL, PILL_OK)}>OpenAI Realtime API Key 저장됨</span>}
            </div>
          )}

          <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3 py-1.5">
            <div className="min-w-0">
              <span id={`${uid}-enabled-label`} className="block text-xs font-medium text-foreground">양방향 음성 통화 활성화</span>
              <span className="block text-[11px] text-muted-foreground">{enabled ? "스레드에서 실시간 음성 통화를 시작할 수 있습니다." : "비활성화 상태에서는 새 음성 통화가 차단됩니다."}</span>
            </div>
            <button
              id={`${uid}-enabled`} type="button" role="switch" aria-checked={enabled} aria-labelledby={`${uid}-enabled-label`}
              data-testid="voice-realtime-enabled-switch" onClick={() => setEnabled((prev) => !prev)}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className={cn("relative inline-flex h-6 w-11 items-center rounded-full border transition-colors duration-150 motion-reduce:transition-none", enabled ? "border-[color:var(--pw-token-success)] bg-[color:var(--pw-token-success)]" : "border-border bg-muted-foreground/25")}>
                <span aria-hidden="true" style={{ transform: enabled ? "translateX(1.25rem)" : "translateX(0.25rem)" }} className="size-4 rounded-full bg-card shadow-xs transition-transform duration-150 motion-reduce:transition-none" />
              </span>
            </button>
          </div>

          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <div className="min-w-0 space-y-1">
              <label htmlFor={`${uid}-url`} className="block text-xs font-medium text-muted-foreground">LiveKit Server URL</label>
              <Input id={`${uid}-url`} type="url" value={livekitUrl} onChange={(e) => setLivekitUrl(e.target.value)} placeholder="wss://livekit.example.com" aria-describedby={`${uid}-url-hint`} className={FIELD} />
              <p id={`${uid}-url-hint`} className="text-[11px] text-muted-foreground">wss:// 또는 https:// 공개 호스트만 허용됩니다 (내부망·사설 IP 차단).</p>
            </div>
            <div className="min-w-0 space-y-1.5">
              <span id={`${uid}-model-group`} className="block text-xs font-medium text-muted-foreground">기본 음성 모델</span>
              <div role="group" aria-labelledby={`${uid}-model-group`} className="flex flex-wrap items-center gap-1.5">
                {MODEL_PRESETS.map((preset) => {
                  const active = !customModelMode && defaultModel === preset;
                  return (
                    <button key={preset} type="button" aria-pressed={active} data-testid={`voice-model-preset-${preset}`} onClick={() => { setCustomModelMode(false); setDefaultModel(preset); }} className={cn(PRESET_BTN, active ? PILL_OK : PRESET_IDLE)}>
                      {preset}
                    </button>
                  );
                })}
                <button type="button" aria-pressed={customModelMode} data-testid="voice-model-preset-custom" onClick={() => setCustomModelMode(true)} className={cn(PRESET_BTN, customModelMode ? PILL_OK : PRESET_IDLE)}>
                  직접 입력
                </button>
              </div>
              {customModelMode && (
                <Input id={`${uid}-model`} type="text" aria-label="기본 음성 모델 직접 입력" data-testid="voice-model-custom-input" value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)} placeholder={DEFAULT_MODEL} className={FIELD} />
              )}
            </div>
          </div>

          <div className="grid min-w-0 gap-3 sm:grid-cols-3">
            {secretFields.map((f) => (
              <div key={f.id} className="min-w-0 space-y-1">
                <label htmlFor={f.id} className="block text-xs font-medium text-muted-foreground">{f.label}</label>
                <Input id={f.id} type="password" autoComplete="new-password" value={f.val} onChange={(e) => f.set(e.target.value)} placeholder={f.has ? KEEP_HINT : f.ph} className={FIELD} />
              </div>
            ))}
          </div>

          {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">{error}</p>}
          {notice && (
            <p aria-live="polite" className="flex items-center gap-1.5 text-xs text-[color:var(--pw-token-success-text)]">
              <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" /><span>{notice}</span>
            </p>
          )}
          {testResult && (
            <div aria-live="polite" data-testid="voice-realtime-test-result" className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-xs tabular-nums">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">연결 설정 진단 결과</span>
                <span className={cn(PILL, testResult.ok ? PILL_OK : PILL_WARN)}>{testResult.ok ? "테스트 통과" : "점검 필요"}</span>
              </div>
              <ul className="space-y-1.5">
                {checkRows.map((row) => (
                  <li key={row.key} data-testid={`voice-check-row-${row.key}`} className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-background/80 px-2.5 py-1.5">
                    <span className="flex min-w-0 items-center gap-1.5 text-foreground">
                      {row.passed
                        ? <CheckCircle2 className="size-3.5 shrink-0 text-[color:var(--pw-token-success-text)]" aria-hidden="true" />
                        : <AlertTriangle className="size-3.5 shrink-0 text-[color:var(--pw-token-warning-text)]" aria-hidden="true" />}
                      <span className="truncate">{row.label}</span>
                    </span>
                    <span className={cn(PILL, row.passed ? PILL_OK : PILL_WARN)}>{row.passed ? "통과" : "확인 필요"}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex min-w-0 flex-wrap items-center gap-2 pt-1">
            <Button type="submit" size="sm" disabled={busy !== null} className="h-8 bg-primary text-xs text-primary-foreground hover:bg-primary/90">{busy === "save" ? "저장 중..." : "저장"}</Button>
            <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={handleTest} className="h-8 text-xs">
              <Wifi className="mr-1.5 size-3.5" aria-hidden="true" />{busy === "test" ? "테스트 중..." : "연결 설정 테스트"}
            </Button>
            {confirmDelete ? (
              <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-xs text-destructive">설정을 삭제할까요?</span>
                <Button type="button" variant="destructive" size="sm" disabled={busy !== null} onClick={handleDelete} className="h-8 text-xs">삭제 확인</Button>
                <Button type="button" variant="ghost" size="sm" disabled={busy !== null} onClick={() => setConfirmDelete(false)} className="h-8 text-xs">취소</Button>
              </div>
            ) : (
              <Button type="button" variant="ghost" size="sm" disabled={busy !== null || !view.configured} onClick={() => setConfirmDelete(true)} className="ml-auto h-8 text-xs text-destructive hover:text-destructive">
                <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />설정 삭제
              </Button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
