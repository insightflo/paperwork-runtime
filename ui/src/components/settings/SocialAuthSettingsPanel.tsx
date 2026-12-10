import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, KeyRound, ShieldCheck } from "lucide-react";
import {
  buildSocialCallbackUrl, instanceSettingsApi, type SocialAuthProviderId,
  type SocialAuthProviderPatch, type SocialAuthProviderPublicConfig, type UsageLimitGateGeneralSettings,
} from "@/api/instanceSettings";
import { Input } from "@/components/ui/input";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

interface ProviderMeta { id: SocialAuthProviderId; label: string; summary: string; consoleUrl: string; consoleName: string; supportsTenantId?: boolean }
interface ProviderDraft { enabled: boolean; clientId: string; clientSecret: string; tenantId: string }
interface ProviderFeedback { kind: "status" | "error"; message: string }

const SECONDARY_PROVIDERS: readonly ProviderMeta[] = [
  { id: "github", label: "GitHub", summary: "개발자 팀 OAuth 앱 연동", consoleUrl: "https://github.com/settings/developers", consoleName: "GitHub OAuth Apps" },
  { id: "kakao", label: "Kakao", summary: "카카오 로그인 REST API 앱 연동", consoleUrl: "https://developers.kakao.com/console/app", consoleName: "Kakao Developers" },
  { id: "naver", label: "Naver", summary: "네이버 로그인 오픈 API 연동", consoleUrl: "https://developers.naver.com/apps/#/list", consoleName: "Naver Developers" },
  { id: "microsoft", label: "Microsoft Entra ID", summary: "사내 Microsoft 365 · Azure AD SSO", consoleUrl: "https://entra.microsoft.com/", consoleName: "Microsoft Entra", supportsTenantId: true },
];

const SAVE_OK = "저장 완료 — 재시작 없이 로그인 화면에 즉시 반영됐습니다.";
const RESET_OK = "시크릿 초기화 완료 — 새 시크릿을 입력하거나 환경변수로 대체할 수 있습니다.";
const ENV_SECRET_REQUIRED = "환경변수 설정을 웹 저장으로 전환하려면 Client Secret도 함께 입력해야 합니다.";
const WARN_BADGE = "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]";

function getStatusBadge(config?: SocialAuthProviderPublicConfig): { label: string; className: string } {
  if (config?.enabled) {
    if (config.source === "env") return { label: "활성 · 환경변수", className: "border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)]" };
    return config.source === "saved" && Boolean(config.clientId) && config.clientSecretConfigured
      ? { label: "활성 · 저장됨", className: "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]" }
      : { label: "설정 미완료", className: WARN_BADGE };
  }
  if (config && (config.source !== "none" || Boolean(config.clientId) || config.clientSecretConfigured)) return { label: "비활성", className: WARN_BADGE };
  return { label: "미설정", className: "border-border bg-muted text-muted-foreground" };
}
const toBaseDraft = (c?: SocialAuthProviderPublicConfig): ProviderDraft => ({
  enabled: c?.enabled ?? false, clientId: c?.clientId ?? "", clientSecret: "", tenantId: c?.tenantId ?? "",
});

function CopyableCodeRow({ label, value, copiedKey, copyId, onCopy }: {
  label: string; value: string; copiedKey: string | null; copyId: string; onCopy: (id: string, text: string) => void;
}) {
  const copied = copiedKey === copyId;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/70 px-2.5 py-1.5">
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
        <code className="block truncate font-mono text-xs text-foreground">{value}</code>
      </div>
      <button type="button" onClick={() => onCopy(copyId, value)} aria-label={`${label} 복사`}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground hover:bg-accent">
        {copied ? <Check className="size-3.5 text-[var(--pw-token-success)]" aria-hidden /> : <Copy className="size-3.5 text-muted-foreground" aria-hidden />}
        <span>{copied ? "복사됨" : "복사"}</span>
      </button>
    </div>
  );
}

export interface SocialAuthSettingsPanelProps { settings?: UsageLimitGateGeneralSettings | null; onSaved?: () => void; origin?: string; embedded?: boolean }

export function SocialAuthSettingsPanel({ settings, onSaved, origin, embedded = false }: SocialAuthSettingsPanelProps) {
  const queryClient = useQueryClient();
  const resolvedOrigin = (origin ?? (typeof window !== "undefined" ? window.location.origin : "")).replace(/\/+$/, "");
  const initialGoogle = settings?.socialAuth?.google;
  const [guideOpen, setGuideOpen] = useState(() => !(initialGoogle?.clientId && initialGoogle?.clientSecretConfigured));
  const [expanded, setExpanded] = useState<Partial<Record<SocialAuthProviderId, boolean>>>({});
  const [edits, setEdits] = useState<Partial<Record<SocialAuthProviderId, Partial<ProviderDraft>>>>({});
  const [savedSnapshots, setSavedSnapshots] = useState<Partial<Record<SocialAuthProviderId, SocialAuthProviderPublicConfig>>>({});
  const [feedback, setFeedback] = useState<Partial<Record<SocialAuthProviderId, ProviderFeedback>>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<SocialAuthProviderId | null>(null);

  const getConfig = (id: SocialAuthProviderId) => savedSnapshots[id] ?? settings?.socialAuth?.[id];
  const getDraft = (id: SocialAuthProviderId): ProviderDraft => ({ ...toBaseDraft(getConfig(id)), ...edits[id] });
  const patchDraft = (id: SocialAuthProviderId, patch: Partial<ProviderDraft>) => {
    setEdits((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
    setFeedback((prev) => (prev[id] ? { ...prev, [id]: undefined } : prev));
  };

  const handleCopy = (id: string, value: string) => {
    void navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedKey(id);
    window.setTimeout(() => setCopiedKey((cur) => (cur === id ? null : cur)), 1800);
  };

  const saveMutation = useMutation({
    mutationFn: async ({ id, patch }: { id: SocialAuthProviderId; patch: SocialAuthProviderPatch; message: string }) => {
      setSavingId(id);
      return instanceSettingsApi.updateGeneral({ socialAuth: { [id]: patch } });
    },
    onSuccess: async (updated, { id, message }) => {
      const nextCfg = updated?.socialAuth?.[id];
      if (nextCfg) setSavedSnapshots((prev) => ({ ...prev, [id]: nextCfg }));
      setEdits((prev) => { const next = { ...prev }; delete next[id]; return next; });
      setFeedback((prev) => ({ ...prev, [id]: { kind: "status", message } }));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.auth.providers }),
        queryClient.invalidateQueries({ queryKey: queryKeys.auth.capabilities }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instance.generalSettings }),
        queryClient.invalidateQueries({ queryKey: ["instance-settings", "general"] }),
      ]);
      onSaved?.();
    },
    onError: (err, { id }) => setFeedback((prev) => ({
      ...prev, [id]: { kind: "error", message: err instanceof Error ? err.message : "소셜 로그인 설정 저장에 실패했습니다." },
    })),
    onSettled: () => setSavingId(null),
  });

  const submitProvider = (id: SocialAuthProviderId) => {
    const draft = getDraft(id);
    const secret = draft.clientSecret.trim();
    if (getConfig(id)?.source === "env" && draft.enabled && !secret) {
      setFeedback((prev) => ({ ...prev, [id]: { kind: "error", message: ENV_SECRET_REQUIRED } }));
      return;
    }
    const patch: SocialAuthProviderPatch = {
      enabled: draft.enabled,
      clientId: draft.clientId.trim() || null,
      ...(secret ? { clientSecret: secret } : {}),
      ...(id === "microsoft" ? { tenantId: draft.tenantId.trim() || null } : {}),
    };
    saveMutation.mutate({ id, patch, message: SAVE_OK });
  };
  const resetSecret = (id: SocialAuthProviderId) => saveMutation.mutate({ id, patch: { clientSecret: null }, message: RESET_OK });

  const renderSwitch = (id: SocialAuthProviderId, label: string, enabled: boolean) => (
    <button type="button" role="switch" aria-checked={enabled} aria-label={`${label} 소셜 로그인 활성화`}
      disabled={savingId === id} onClick={() => patchDraft(id, { enabled: !enabled })}
      className={cn("relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent transition-colors disabled:opacity-60",
        enabled ? "bg-primary" : "bg-muted-foreground/35")}>
      <span className={cn("inline-block size-3.5 rounded-full bg-card shadow-xs transition-transform",
        enabled ? "translate-x-4" : "translate-x-0.5")} />
    </button>
  );

  const renderForm = (id: SocialAuthProviderId, saveLabel: string, supportsTenantId = false) => {
    const draft = getDraft(id);
    const fb = feedback[id];
    const secretConfigured = getConfig(id)?.clientSecretConfigured === true;
    const isSaving = savingId === id;
    return (
      <div className="space-y-3">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={`social-auth-${id}-client-id`} className="text-xs font-medium text-foreground">Client ID</label>
            <Input id={`social-auth-${id}-client-id`} value={draft.clientId} autoComplete="off" placeholder="OAuth Client ID 입력"
              className="h-8 rounded-md font-mono text-xs" onChange={(e) => patchDraft(id, { clientId: e.target.value })} />
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={`social-auth-${id}-client-secret`} className="text-xs font-medium text-foreground">Client Secret</label>
              {secretConfigured && (
                <button type="button" disabled={isSaving} onClick={() => resetSecret(id)}
                  className="text-[11px] font-medium text-destructive hover:underline disabled:opacity-60">시크릿 초기화</button>
              )}
            </div>
            <Input id={`social-auth-${id}-client-secret`} type="password" value={draft.clientSecret} autoComplete="new-password"
              placeholder={secretConfigured ? "저장됨 — 변경할 때만 새로 입력" : "클라이언트 시크릿 입력"}
              className="h-8 rounded-md font-mono text-xs" onChange={(e) => patchDraft(id, { clientSecret: e.target.value })} />
          </div>
        </div>
        {supportsTenantId && (
          <div className="max-w-sm space-y-1">
            <label htmlFor={`social-auth-${id}-tenant-id`} className="text-xs font-medium text-foreground">Tenant ID (선택 · 기본 common)</label>
            <Input id={`social-auth-${id}-tenant-id`} value={draft.tenantId} autoComplete="off" placeholder="common"
              className="h-8 rounded-md font-mono text-xs" onChange={(e) => patchDraft(id, { tenantId: e.target.value })} />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2.5">
          <button type="button" disabled={isSaving} onClick={() => submitProvider(id)}
            className="inline-flex h-8 items-center rounded-md border border-primary bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-60">
            {isSaving ? "저장 중..." : saveLabel}
          </button>
          {fb?.kind === "status" && <span role="status" className="text-xs font-medium text-[var(--pw-token-success-text)]">{fb.message}</span>}
          {fb?.kind === "error" && <span role="alert" className="text-xs font-medium text-[var(--pw-token-danger-text)]">{fb.message}</span>}
        </div>
      </div>
    );
  };

  const googleDraft = getDraft("google");
  const googleBadge = getStatusBadge(getConfig("google"));

  return (
    <div {...(embedded ? {} : { role: "tabpanel", id: "panel-auth", "aria-labelledby": "tab-auth", tabIndex: 0 })} className="space-y-3 tabular-nums">
      <section className="rounded-xl border border-border bg-card p-4 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <ShieldCheck className="size-4 text-[var(--pw-token-accent)]" aria-hidden />
              <h2 className="text-balance text-sm font-semibold text-foreground">Google 소셜 로그인</h2>
              <span className="rounded-full border border-[var(--pw-token-accent)]/30 bg-[var(--pw-token-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pw-token-accent-text)]">추천 · 1순위</span>
              <span className={cn("rounded-full border px-2 py-0.5 text-[11px] font-medium", googleBadge.className)}>{googleBadge.label}</span>
            </div>
            <p className="text-pretty text-xs leading-5 text-muted-foreground">
              Google Workspace·개인 계정으로 즉시 로그인합니다. 저장 시 서버 재시작 없이 로그인 화면에 반영됩니다.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">{googleDraft.enabled ? "활성" : "꺼짐"}</span>
            {renderSwitch("google", "Google", googleDraft.enabled)}
          </div>
        </div>

        <div className="mt-3 rounded-lg border border-border bg-muted/40">
          <button type="button" aria-expanded={guideOpen} aria-controls="google-oauth-guide" onClick={() => setGuideOpen((v) => !v)}
            className="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-semibold text-foreground hover:bg-accent/50">
            <span className="flex items-center gap-1.5"><KeyRound className="size-3.5 text-muted-foreground" aria-hidden />단계별 발급 가이드 (3단계)</span>
            {guideOpen ? <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden /> : <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />}
          </button>
          {guideOpen && (
            <ol id="google-oauth-guide" className="space-y-2 border-t border-border px-3 py-3 text-xs text-muted-foreground">
              <li className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-foreground">1.</span>
                <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-[var(--pw-token-accent-text)] underline underline-offset-2">
                  Google Cloud Console<ExternalLink className="size-3" aria-hidden />
                </a>
                <span>에서 OAuth 2.0 클라이언트 ID(웹 애플리케이션)를 생성하세요.</span>
              </li>
              <li className="space-y-1">
                <div className="font-medium text-foreground">2. 승인된 자바스크립트 원본에 아래 주소를 추가하세요.</div>
                <CopyableCodeRow label="승인된 자바스크립트 원본" value={resolvedOrigin || "/"} copiedKey={copiedKey} copyId="google-origin" onCopy={handleCopy} />
              </li>
              <li className="space-y-1">
                <div className="font-medium text-foreground">3. 승인된 리디렉션 URI에 아래 콜백 주소를 추가하세요.</div>
                <CopyableCodeRow label="승인된 리디렉션 URI" value={buildSocialCallbackUrl("google", resolvedOrigin)} copiedKey={copiedKey} copyId="google-callback" onCopy={handleCopy} />
              </li>
            </ol>
          )}
        </div>
        <div className="mt-4">{renderForm("google", "저장하고 즉시 반영")}</div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4 shadow-xs">
        <div className="mb-3 space-y-0.5">
          <h3 className="text-balance text-xs font-semibold uppercase text-muted-foreground">추가 소셜 프로바이더</h3>
          <p className="text-pretty text-xs text-muted-foreground">필요한 공급자만 펼쳐 Client ID와 시크릿을 저장하면 로그인 화면에 바로 표시됩니다.</p>
        </div>
        <div className="space-y-2">
          {SECONDARY_PROVIDERS.map((meta) => {
            const draft = getDraft(meta.id);
            const badge = getStatusBadge(getConfig(meta.id));
            const isOpen = expanded[meta.id] === true;
            return (
              <div key={meta.id} className="rounded-lg border border-border bg-background/40">
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <button type="button" aria-expanded={isOpen} aria-controls={`social-auth-card-${meta.id}`}
                    onClick={() => setExpanded((prev) => ({ ...prev, [meta.id]: !isOpen }))}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left">
                    {isOpen ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                    <span className="truncate text-xs font-semibold text-foreground">{meta.label}</span>
                    <span className="hidden truncate text-xs text-muted-foreground sm:inline">{meta.summary}</span>
                  </button>
                  <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium", badge.className)}>{badge.label}</span>
                </div>
                {isOpen && (
                  <div id={`social-auth-card-${meta.id}`} className="space-y-3 border-t border-border px-3 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <a href={meta.consoleUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-[var(--pw-token-accent-text)] underline underline-offset-2">
                        {meta.consoleName} 열기<ExternalLink className="size-3" aria-hidden />
                      </a>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-muted-foreground">{draft.enabled ? "활성" : "꺼짐"}</span>
                        {renderSwitch(meta.id, meta.label, draft.enabled)}
                      </div>
                    </div>
                    <CopyableCodeRow label={`${meta.label} 리디렉션 URI`} value={buildSocialCallbackUrl(meta.id, resolvedOrigin)} copiedKey={copiedKey} copyId={`${meta.id}-callback`} onCopy={handleCopy} />
                    {renderForm(meta.id, "저장", meta.supportsTenantId)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
