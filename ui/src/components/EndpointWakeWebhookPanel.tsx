import { useEffect, useId, useState } from "react";
import type { CompanySecret } from "@paperwork/shared";
import { endpointBotsApi, type EndpointWakeWebhookConfig, type TriggerEndpointWakeResult } from "../api/endpointBots";
import { secretsApi } from "../api/secrets";
import { BOT_CTA } from "../lib/bot-copy";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

interface EndpointWakeWebhookPanelProps { companyId: string; deviceId: string; deviceName: string; }

const DEFAULT_COOLDOWN = 300;
const EMPTY_CONFIG: EndpointWakeWebhookConfig = {
  configured: false, enabled: false, url: null, secretId: null,
  hasSecret: false, cooldownSec: DEFAULT_COOLDOWN, lastTriggeredAtMs: null,
};
const FIELD_CLASS =
  "h-9 w-full min-w-0 rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:opacity-50";
const OK_SURFACE = "border-[var(--pw-lime)]/35 bg-[var(--pw-lime-soft)] text-[var(--pw-lime)]";

const errMsg = (error: unknown) => (error instanceof Error ? error.message : String(error));

function formatWakeResult(result: TriggerEndpointWakeResult): { ok: boolean; text: string } {
  if (result.triggered) return { ok: true, text: `테스트 깨우기 성공 (HTTP ${result.status ?? 200})` };
  const reasons: Record<string, string> = {
    cooldown: "쿨다운 대기 중입니다. 잠시 후 다시 시도하세요.",
    ssrf_blocked: "SSRF 보안 정책으로 차단된 주소입니다.",
    disabled: "오프라인 기기 깨우기가 비활성화되어 있습니다.",
    not_configured: "먼저 오프라인 기기 깨우기 설정을 저장하세요.",
    http_error: `테스트 깨우기 실패 (HTTP ${result.status ?? "오류"})`,
  };
  return { ok: false, text: (result.reason && reasons[result.reason]) || `테스트 깨우기 실패 (${result.reason ?? "요청 오류"})` };
}

export function EndpointWakeWebhookPanel({ companyId, deviceId, deviceName }: EndpointWakeWebhookPanelProps) {
  const baseId = useId();
  const [config, setConfig] = useState<EndpointWakeWebhookConfig | null>(null);
  const [secrets, setSecrets] = useState<CompanySecret[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({ enabled: false, url: "", cooldown: String(DEFAULT_COOLDOWN), secretId: "", newSecret: "" });
  const [busyAction, setBusyAction] = useState<"save" | "test" | "delete" | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const applyConfig = (next: EndpointWakeWebhookConfig, clearSecret = false) => {
    setConfig(next);
    setForm((prev) => ({
      enabled: next.enabled, url: next.url ?? "", cooldown: String(next.cooldownSec ?? DEFAULT_COOLDOWN),
      secretId: next.secretId ?? "", newSecret: clearSecret ? "" : prev.newSecret,
    }));
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void Promise.all([endpointBotsApi.getWakeWebhook(companyId, deviceId), secretsApi.list(companyId)])
      .then(([loadedConfig, loadedSecrets]) => {
        if (cancelled) return;
        applyConfig(loadedConfig);
        setSecrets(loadedSecrets);
      })
      .catch((err) => { if (!cancelled) setError(`오프라인 기기 깨우기 설정을 불러오지 못했습니다: ${errMsg(err)}`); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [companyId, deviceId]);

  const busy = loading || busyAction !== null;
  const ssrfHintId = `${baseId}-ssrf-hint`;
  const secretSelectId = `${baseId}-secret-select`;
  const lastTriggered = config?.lastTriggeredAtMs ? new Date(config.lastTriggeredAtMs) : null;

  const runAction = async (kind: "save" | "test" | "delete", label: string, fn: () => Promise<void>) => {
    setError(null);
    setStatusMessage(null);
    setBusyAction(kind);
    try { await fn(); } catch (err) { setError(`${label}: ${errMsg(err)}`); } finally { setBusyAction(null); }
  };

  const handleSave = async () => {
    const trimmedUrl = form.url.trim();
    if (!trimmedUrl.startsWith("https://")) { setStatusMessage(null); setError("https://로 시작하는 공인 HTTPS 주소를 입력하세요."); return; }
    const cooldownSec = Number(form.cooldown);
    if (!Number.isInteger(cooldownSec) || cooldownSec < 30 || cooldownSec > 86400) {
      setStatusMessage(null); setError("쿨다운은 30~86400 사이의 정수로 입력하세요."); return;
    }
    await runAction("save", "오프라인 기기 깨우기 저장에 실패했습니다", async () => {
      let secretId: string | null = form.secretId || null;
      const rawSecret = form.newSecret.trim();
      if (rawSecret) {
        const secretName = `endpoint_wake_secret_${deviceId.slice(0, 8)}`;
        const existing = secrets.find((item) => item.name === secretName);
        const savedSecret = existing
          ? await secretsApi.rotate(existing.id, { value: rawSecret })
          : await secretsApi.create(companyId, { name: secretName, value: rawSecret, description: `오프라인 기기 깨우기 서명 비밀키 (${deviceName})` });
        setForm((prev) => ({ ...prev, newSecret: "" }));
        setSecrets((prev) => existing ? prev.map((s) => (s.id === savedSecret.id ? savedSecret : s)) : [...prev, savedSecret]);
        secretId = savedSecret.id;
      }
      applyConfig(await endpointBotsApi.upsertWakeWebhook(companyId, deviceId, { enabled: form.enabled, url: trimmedUrl, secretId, cooldownSec }), true);
      setConfirmingDelete(false);
      setStatusMessage("오프라인 기기 깨우기 설정이 저장되었습니다.");
    });
  };

  const handleTestWake = () => runAction("test", "테스트 깨우기 요청에 실패했습니다", async () => {
    const outcome = formatWakeResult(await endpointBotsApi.triggerWake(companyId, deviceId, true));
    if (outcome.ok) {
      setStatusMessage(outcome.text);
      setConfig((prev) => (prev ? { ...prev, lastTriggeredAtMs: Date.now() } : prev));
    } else { setError(outcome.text); }
  });

  const handleDelete = () => runAction("delete", "오프라인 기기 깨우기 삭제에 실패했습니다", async () => {
    await endpointBotsApi.deleteWakeWebhook(companyId, deviceId);
    applyConfig(EMPTY_CONFIG, true);
    setConfirmingDelete(false);
    setStatusMessage("오프라인 기기 깨우기 설정이 삭제되었습니다.");
  });

  return (
    <section aria-label={`${deviceName} 오프라인 기기 깨우기 설정`} className="space-y-3 rounded-lg border border-border bg-background p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h4 className="text-sm font-semibold text-balance text-foreground">오프라인 기기 깨우기</h4>
          <p className="text-xs text-pretty text-muted-foreground">오프라인 기기를 공인 HTTPS 웹훅(HMAC-SHA256 서명)으로 자동 깨웁니다.</p>
        </div>
        {config?.hasSecret && <Badge variant="outline" className={OK_SURFACE}>서명 시크릿 연결됨</Badge>}
      </div>

      {loading ? (
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground">설정을 불러오는 중…</p>
      ) : (
        <div className="space-y-3">
          <label className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            <input type="checkbox" checked={form.enabled} disabled={busy}
              onChange={(e) => setForm((p) => ({ ...p, enabled: e.target.checked }))} className="size-4 rounded border-border accent-primary" />
            <span>오프라인 자동 깨우기 활성화</span>
          </label>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground sm:col-span-2">
              웹훅 주소 (HTTPS)
              <input type="url" aria-label="Wake Webhook URL" aria-describedby={ssrfHintId} value={form.url} disabled={busy}
                onChange={(e) => setForm((p) => ({ ...p, url: e.target.value }))} placeholder="https://wake.example.com/hook" className={FIELD_CLASS} />
              <span id={ssrfHintId} className="text-[11px] font-normal text-muted-foreground">공인 HTTPS(443) 주소만 허용, 사설 IP 차단</span>
            </label>
            <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
              쿨다운 (초, 30~86400)
              <input type="number" min={30} max={86400} aria-label="Wake 쿨다운 초" value={form.cooldown} disabled={busy}
                onChange={(e) => setForm((p) => ({ ...p, cooldown: e.target.value }))} className={`${FIELD_CLASS} tabular-nums`} />
            </label>
          </div>
          <div className="grid gap-3 rounded-md border border-border bg-muted/30 p-3 sm:grid-cols-2">
            <div className="grid min-w-0 gap-1">
              <label htmlFor={secretSelectId} className="text-xs font-medium text-muted-foreground">서명 비밀키 선택 (HMAC-SHA256)</label>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <select id={secretSelectId} aria-label="서명 비밀키 선택" value={form.secretId} disabled={busy}
                  onChange={(e) => setForm((p) => ({ ...p, secretId: e.target.value }))} className={`${FIELD_CLASS} flex-1`}>
                  <option value="">서명 비밀키 미사용 (연결 해제)</option>
                  {secrets.map((secret) => <option key={secret.id} value={secret.id}>{secret.name}</option>)}
                </select>
                {form.secretId && (
                  <Button type="button" variant="outline" size="sm" disabled={busy}
                    onClick={() => setForm((p) => ({ ...p, secretId: "" }))}>{BOT_CTA.disconnectDevice}</Button>
                )}
              </div>
            </div>
            <label className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">
              새 서명 비밀키 직접 입력
              <input type="password" autoComplete="new-password" aria-label="새 서명 시크릿 직접 입력" value={form.newSecret}
                disabled={busy} onChange={(e) => setForm((p) => ({ ...p, newSecret: e.target.value }))}
                placeholder="저장 시 암호화 후 즉시 초기화됩니다" className={FIELD_CLASS} />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" aria-label={BOT_CTA.saveChanges} disabled={busy} onClick={() => void handleSave()}>
                {busyAction === "save" ? "저장 중…" : "저장"}
              </Button>
              <Button type="button" variant="outline" size="sm" aria-label="지금 깨우기 테스트" disabled={busy || !config?.configured} onClick={() => void handleTestWake()}>
                {busyAction === "test" ? "깨우기 요청 중…" : "테스트 깨우기"}
              </Button>
              {config?.configured && !confirmingDelete && (
                <Button type="button" variant="outline" size="sm" aria-label="설정 삭제" disabled={busy} onClick={() => setConfirmingDelete(true)}>삭제</Button>
              )}
            </div>
            {lastTriggered && (
              <p className="text-xs tabular-nums text-muted-foreground">
                마지막 깨우기: <time dateTime={lastTriggered.toISOString()}>{lastTriggered.toLocaleString("ko-KR")}</time>
              </p>
            )}
          </div>
          {confirmingDelete && (
            <div role="group" aria-label={`${deviceName} 오프라인 기기 깨우기 삭제 확인`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-2.5">
              <p className="text-xs text-foreground">이 기기의 오프라인 깨우기 설정을 삭제할까요?</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirmingDelete(false)}>{BOT_CTA.cancel}</Button>
                <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => void handleDelete()}>
                  {busyAction === "delete" ? "삭제 중…" : "삭제 확인"}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {statusMessage && <p role="status" aria-live="polite" className={`rounded-md border px-3 py-2 text-xs ${OK_SURFACE}`}>{statusMessage}</p>}
      {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}
    </section>
  );
}
