import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Mail, Send, ShieldCheck } from "lucide-react";
import {
  instanceSettingsApi, type InstanceAuthMethodsSettings, type InstanceEmailDeliveryPatch,
  type InstanceEmailDeliveryStatus, type InstanceSocialAuthSettings, type SocialAuthProviderId,
  type TestEmailDeliveryInput, type UsageLimitGateGeneralSettings, type UsageLimitGateGeneralSettingsPatch,
} from "@/api/instanceSettings";
import { Input } from "@/components/ui/input";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

interface EmailDraft { enabled: boolean; host: string; port: string; secure: boolean; from: string; user: string; password: string; clearPassword: boolean }
interface AuthDraft { emailPassword: boolean; emailOtp: boolean }
interface Feedback { kind: "status" | "warning" | "error"; message: string }

const SMTP_PRESETS = [
  { id: "gmail", label: "Gmail", host: "smtp.gmail.com", port: 465, secure: true },
  { id: "resend", label: "Resend", host: "smtp.resend.com", port: 465, secure: true },
  { id: "custom", label: "직접 입력", host: "", port: 587, secure: false },
] as const;
const SOCIAL_LABELS: readonly [SocialAuthProviderId, string][] = [
  ["google", "Google"], ["github", "GitHub"], ["microsoft", "Microsoft"], ["kakao", "Kakao"], ["naver", "Naver"],
];
const BADGES = {
  ok: "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  accent: "border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)]",
  warn: "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]",
  danger: "border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]",
  muted: "border-border bg-muted text-muted-foreground",
} as const;
const FEEDBACK_CLS = { status: "text-[var(--pw-token-success-text)]", warning: "text-[var(--pw-token-warning-text)]", error: "text-[var(--pw-token-danger-text)]" } as const;

function getEmailSourceBadge(cfg?: InstanceEmailDeliveryStatus) {
  if (cfg?.decryptFailed) return { label: "복호화 오류", className: BADGES.danger };
  if (cfg?.source === "saved") {
    return cfg.enabled && cfg.host && cfg.from && (!cfg.user || cfg.passwordConfigured)
      ? { label: "DB 설정", className: BADGES.ok } : { label: "DB 설정 · 비활성", className: BADGES.warn };
  }
  return cfg?.source === "env" ? { label: "환경변수(ENV)", className: BADGES.accent } : { label: "미설정", className: BADGES.muted };
}

const getActiveSocialLabels = (social?: InstanceSocialAuthSettings): string[] =>
  social ? SOCIAL_LABELS.filter(([id]) => { const c = social[id]; return Boolean(c?.enabled && (c.source === "env" || (c.source === "saved" && c.clientId && c.clientSecretConfigured))); }).map(([, l]) => l) : [];

const toBaseEmailDraft = (cfg?: InstanceEmailDeliveryStatus): EmailDraft => ({
  enabled: cfg?.enabled ?? false, host: cfg?.host ?? "", port: String(cfg?.port ?? 587),
  secure: cfg?.secure ?? false, from: cfg?.from ?? "", user: cfg?.user ?? "", password: "", clearPassword: false,
});

const Field = ({ id, label, children }: { id: string; label: string; children: ReactNode }) => (
  <div className="space-y-1"><label htmlFor={id} className="text-xs font-medium text-foreground">{label}</label>{children}</div>
);
const FeedbackLine = ({ feedback }: { feedback: Feedback | null }) =>
  feedback ? <span role={feedback.kind === "status" ? "status" : "alert"} className={cn("text-xs font-medium", FEEDBACK_CLS[feedback.kind])}>{feedback.message}</span> : null;

export interface EmailAuthSettingsPanelProps { settings?: UsageLimitGateGeneralSettings | null; onSaved?: () => void }

export function EmailAuthSettingsPanel({ settings, onSaved }: EmailAuthSettingsPanelProps) {
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState<{ email?: InstanceEmailDeliveryStatus; auth?: InstanceAuthMethodsSettings }>({});
  const [emailEdits, setEmailEdits] = useState<Partial<EmailDraft> | null>(null);
  const [authEdits, setAuthEdits] = useState<Partial<AuthDraft> | null>(null);
  const [testRecipient, setTestRecipient] = useState("");
  const [testFeedback, setTestFeedback] = useState<Feedback | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<Feedback | null>(null);
  const emailConfig = saved.email ?? settings?.emailDelivery;
  const authConfig = saved.auth ?? settings?.authMethods;
  const emailDraft: EmailDraft = { ...toBaseEmailDraft(emailConfig), ...emailEdits };
  const authDraft: AuthDraft = {
    emailPassword: authEdits?.emailPassword ?? authConfig?.emailPassword.enabled ?? true,
    emailOtp: authEdits?.emailOtp ?? authConfig?.emailOtp.enabled ?? false,
  };
  const smtpDirty = emailEdits !== null;
  const parsedPort = Number.parseInt(emailDraft.port, 10);
  const portValid = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535;
  const isSaved = emailConfig?.source === "saved";
  const passwordConfigured = emailConfig?.passwordConfigured === true;
  const tupleChanged = isSaved && passwordConfigured && (
    emailDraft.host.trim().toLowerCase() !== (emailConfig.host ?? "").trim().toLowerCase() ||
    !portValid || parsedPort !== emailConfig.port || emailDraft.secure !== emailConfig.secure ||
    emailDraft.user.trim() !== (emailConfig.user ?? "").trim()
  );
  const canReusePwd = isSaved && passwordConfigured && !emailConfig?.decryptFailed && !emailDraft.clearPassword && !tupleChanged;
  const pwdSatisfied = !emailDraft.user.trim() || Boolean(emailDraft.password.trim()) || canReusePwd;
  const smtpReady = smtpDirty
    ? emailDraft.enabled && Boolean(emailDraft.host.trim()) && Boolean(emailDraft.from.trim()) && portValid && pwdSatisfied
    : emailConfig?.source === "env" || Boolean(isSaved && emailConfig.enabled && !emailConfig.decryptFailed && emailConfig.host && emailConfig.from && (!emailConfig.user || passwordConfigured));
  const activeSocial = getActiveSocialLabels(settings?.socialAuth);
  const isLockedOut = (authDraft.emailPassword ? 1 : 0) + (authDraft.emailOtp && smtpReady ? 1 : 0) + (activeSocial.length > 0 ? 1 : 0) === 0;
  const otpNeedsSmtp = authDraft.emailOtp && !smtpReady;

  const patchEmail = (patch: Partial<EmailDraft>) => { setEmailEdits((prev) => ({ ...(prev ?? {}), ...patch })); setSaveFeedback(null); setTestFeedback(null); };
  const patchAuth = (patch: Partial<AuthDraft>) => { setAuthEdits((prev) => ({ ...(prev ?? {}), ...patch })); setSaveFeedback(null); };
  const buildEmailPatch = (): InstanceEmailDeliveryPatch => {
    const pwd = emailDraft.password.trim();
    return {
      enabled: emailDraft.enabled, host: emailDraft.host.trim() || null, port: portValid ? parsedPort : (emailDraft.secure ? 465 : 587),
      secure: emailDraft.secure, from: emailDraft.from.trim() || null, user: emailDraft.user.trim() || null,
      ...(emailDraft.clearPassword ? { password: null } : pwd ? { password: pwd } : {}),
    };
  };

  const testMutation = useMutation({
    mutationFn: (payload: TestEmailDeliveryInput) => instanceSettingsApi.testEmailDelivery(payload),
    onSuccess: () => setTestFeedback({ kind: "status", message: "테스트 메일을 발송했습니다. 수신함을 확인해 주세요." }),
    onError: (err) => setTestFeedback({ kind: "error", message: err instanceof Error ? err.message : "테스트 메일 발송에 실패했습니다." }),
  });
  const saveMutation = useMutation({
    mutationFn: (patch: UsageLimitGateGeneralSettingsPatch) => instanceSettingsApi.updateGeneral(patch),
    onSuccess: async (updated) => {
      setSaved((prev) => ({ email: updated?.emailDelivery ?? prev.email, auth: updated?.authMethods ?? prev.auth }));
      setEmailEdits(null); setAuthEdits(null);
      setSaveFeedback(updated?.reloadWarning
        ? { kind: "warning", message: updated.reloadWarning }
        : { kind: "status", message: "저장 완료 — 이메일 및 로그인 방식 설정이 즉시 반영됐습니다." });
      await Promise.all([
        queryKeys.instance.generalSettings, queryKeys.auth.providers, queryKeys.auth.capabilities, ["instance-settings", "general"],
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
      onSaved?.();
    },
    onError: (err) => setSaveFeedback({ kind: "error", message: err instanceof Error ? err.message : "이메일 · 로그인 설정 저장에 실패했습니다." }),
  });

  const handleTestEmail = () => {
    setTestFeedback(null);
    const recipient = testRecipient.trim();
    if (!smtpDirty && (emailConfig?.source === "saved" || emailConfig?.source === "env") && !emailConfig.decryptFailed) {
      testMutation.mutate(recipient ? { recipientEmail: recipient } : {}); return;
    }
    const err = !emailDraft.host.trim() || !emailDraft.from.trim() || !portValid
      ? "테스트 메일을 보내려면 SMTP 호스트, 유효한 포트(1~65535), 발신 주소를 입력해야 합니다."
      : emailDraft.user.trim() && !emailDraft.password.trim() && !canReusePwd
        ? "인증 사용자명이 설정된 경우 비밀번호를 입력해 주세요." : null;
    if (err) { setTestFeedback({ kind: "error", message: err }); return; }
    testMutation.mutate({ ...(recipient ? { recipientEmail: recipient } : {}), draft: buildEmailPatch() });
  };
  const handleSave = () => {
    if (isLockedOut || otpNeedsSmtp) return;
    if (smtpDirty) {
      const err = !portValid ? "포트는 1~65535 사이의 정수여야 합니다."
        : emailDraft.enabled && (!emailDraft.host.trim() || !emailDraft.from.trim()) ? "SMTP 발송을 활성화하려면 호스트와 발신 주소를 모두 입력해야 합니다."
        : emailDraft.enabled && !pwdSatisfied ? "호스트·포트·TLS·사용자명을 변경했거나 저장된 비밀번호가 없어 SMTP 비밀번호를 다시 입력해야 합니다." : null;
      if (err) { setSaveFeedback({ kind: "error", message: err }); return; }
    }
    saveMutation.mutate({
      ...(smtpDirty ? { emailDelivery: buildEmailPatch() } : {}),
      authMethods: { emailPassword: { enabled: authDraft.emailPassword }, emailOtp: { enabled: authDraft.emailOtp } },
    });
  };

  const sourceBadge = getEmailSourceBadge(emailConfig);
  const inputCls = "h-8 rounded-md font-mono text-xs";
  return (
    <div className="space-y-4 tabular-nums">
      <section className="rounded-xl border border-border bg-card p-4 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Mail className="size-4 text-[var(--pw-token-accent)]" aria-hidden />
              <h2 className="text-balance text-sm font-semibold text-foreground">이메일 발송 서버 (SMTP)</h2>
              <span className={cn("rounded-full border px-2 py-0.5 text-[11px] font-medium", sourceBadge.className)}>{sourceBadge.label}</span>
            </div>
            <p className="text-pretty text-xs leading-5 text-muted-foreground">비밀번호 재설정과 이메일 인증 코드(OTP) 발송에 사용할 SMTP 서버를 설정합니다.</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">{emailDraft.enabled ? "활성" : "꺼짐"}</span>
            <button type="button" role="switch" aria-checked={emailDraft.enabled} aria-label="이메일 발송 서버(SMTP) 활성화"
              disabled={saveMutation.isPending} onClick={() => patchEmail({ enabled: !emailDraft.enabled })}
              className={cn("relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent transition-colors disabled:opacity-50", emailDraft.enabled ? "bg-primary" : "bg-muted-foreground/35")}>
              <span className={cn("inline-block size-3.5 rounded-full bg-card shadow-xs transition-transform", emailDraft.enabled ? "translate-x-4" : "translate-x-0.5")} />
            </button>
          </div>
        </div>
        {emailConfig?.decryptFailed && (
          <div role="alert" className={cn("mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs", BADGES.danger)}>
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>저장된 SMTP 비밀번호를 복호화할 수 없어 메일 발송이 중지되었습니다. 비밀번호를 다시 입력해 저장하세요.</span>
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="SMTP 빠른 프리셋">
          <span className="mr-1 text-xs font-medium text-muted-foreground">빠른 프리셋:</span>
          {SMTP_PRESETS.map((p) => (
            <button key={p.id} type="button" onClick={() => patchEmail({ enabled: p.id !== "custom" ? true : emailDraft.enabled, host: p.host, port: String(p.port), secure: p.secure })}
              className="rounded-md border border-border bg-background/70 px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent">{p.label}</button>
          ))}
        </div>
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          <Field id="smtp-host" label="SMTP 호스트"><Input id="smtp-host" value={emailDraft.host} autoComplete="off" placeholder="smtp.gmail.com" className={inputCls} onChange={(e) => patchEmail({ host: e.target.value })} /></Field>
          <div className="grid grid-cols-2 gap-2.5">
            <Field id="smtp-port" label="포트"><Input id="smtp-port" type="number" min={1} max={65535} value={emailDraft.port} className={inputCls} onChange={(e) => patchEmail({ port: e.target.value })} /></Field>
            <div className="flex flex-col justify-end pb-1">
              <label htmlFor="smtp-secure" className="inline-flex items-center gap-2 text-xs font-medium text-foreground">
                <input id="smtp-secure" type="checkbox" checked={emailDraft.secure} onChange={(e) => patchEmail({ secure: e.target.checked })} /><span>TLS/SSL 보안 연결</span>
              </label>
            </div>
          </div>
          <Field id="smtp-from" label="발신 주소 (From)"><Input id="smtp-from" value={emailDraft.from} autoComplete="off" placeholder="noreply@example.com" className={inputCls} onChange={(e) => patchEmail({ from: e.target.value })} /></Field>
          <Field id="smtp-user" label="인증 사용자명 (Username)"><Input id="smtp-user" value={emailDraft.user} autoComplete="off" placeholder="선택 · SMTP 계정" className={inputCls} onChange={(e) => patchEmail({ user: e.target.value })} /></Field>
          <div className="space-y-1 md:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <label htmlFor="smtp-password" className="text-xs font-medium text-foreground">SMTP 비밀번호</label>
                {passwordConfigured && !emailDraft.clearPassword && (
                  <span className={cn("rounded-full border px-2 py-0.5 text-[11px] font-medium", tupleChanged ? BADGES.warn : BADGES.ok)}>{tupleChanged ? "재입력 필요" : "저장됨 (Configured)"}</span>
                )}
              </div>
              {passwordConfigured && (
                <button type="button" disabled={saveMutation.isPending} onClick={() => patchEmail({ clearPassword: !emailDraft.clearPassword, password: "" })}
                  className="text-[11px] font-medium text-destructive hover:underline disabled:opacity-60">{emailDraft.clearPassword ? "초기화 취소" : "비밀번호 초기화"}</button>
              )}
            </div>
            <Input id="smtp-password" type="password" value={emailDraft.password} autoComplete="new-password" disabled={emailDraft.clearPassword}
              placeholder={canReusePwd ? "저장됨 — 변경할 때만 새로 입력" : "앱 비밀번호 또는 SMTP 키 입력"} className={inputCls} onChange={(e) => patchEmail({ password: e.target.value, clearPassword: false })} />
            <p className={cn("text-[11px] leading-4", tupleChanged ? "font-medium text-[var(--pw-token-warning-text)]" : "text-muted-foreground")}>
              호스트·포트·TLS·사용자명을 변경하면 저장된 비밀번호가 초기화되므로 비밀번호를 다시 입력해야 합니다.
            </p>
          </div>
        </div>
        <div className="mt-4 rounded-lg border border-border bg-muted/35 p-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-52 flex-1">
              <Field id="smtp-test-recipient" label="테스트 메일 수신 주소">
                <Input id="smtp-test-recipient" type="email" value={testRecipient} autoComplete="email" placeholder="미입력 시 관리자 세션 이메일 (local_implicit은 필수)" className="h-8 rounded-md text-xs" onChange={(e) => setTestRecipient(e.target.value)} />
              </Field>
            </div>
            <button type="button" disabled={testMutation.isPending} onClick={handleTestEmail}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-xs font-semibold text-foreground hover:bg-accent disabled:opacity-60">
              <Send className="size-3.5" aria-hidden /><span>{testMutation.isPending ? "발송 중..." : "테스트 메일 보내기"}</span>
            </button>
          </div>
          {testFeedback && <div className="mt-2"><FeedbackLine feedback={testFeedback} /></div>}
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4 shadow-xs">
        <div className="flex items-center gap-2"><ShieldCheck className="size-4 text-[var(--pw-token-accent)]" aria-hidden /><h2 className="text-balance text-sm font-semibold text-foreground">로그인 방식 선택 (Login Methods)</h2></div>
        <p className="mt-1 text-pretty text-xs leading-5 text-muted-foreground">로그인 화면에서 허용할 인증 수단을 선택합니다. 최소 1개 이상의 동작 가능한 로그인 방식이 유지되어야 합니다.</p>
        <div className="mt-3 space-y-2.5">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/50 px-3 py-2.5">
            <div className="space-y-0.5"><label htmlFor="auth-method-email-password" className="text-xs font-semibold text-foreground">이메일 · 비밀번호 로그인</label><p className="text-[11px] text-muted-foreground">이메일과 비밀번호로 로그인 및 회원가입을 허용합니다.</p></div>
            <input id="auth-method-email-password" type="checkbox" checked={authDraft.emailPassword} disabled={saveMutation.isPending} onChange={(e) => patchAuth({ emailPassword: e.target.checked })} />
          </div>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/50 px-3 py-2.5">
            <div className="space-y-0.5"><label htmlFor="auth-method-email-otp" className="text-xs font-semibold text-foreground">이메일 인증 코드 로그인 (OTP)</label><p className="text-[11px] text-muted-foreground">{smtpReady ? "비밀번호 없이 6자리 일회용 이메일 코드로 로그인합니다." : "활성 SMTP 서버 설정이 완료되어야 이메일 인증 코드 로그인을 켤 수 있습니다."}</p></div>
            <input id="auth-method-email-otp" type="checkbox" checked={authDraft.emailOtp} disabled={saveMutation.isPending || (!smtpReady && !authDraft.emailOtp)} onChange={(e) => patchAuth({ emailOtp: e.target.checked })} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs">
            <span className="font-medium text-foreground">소셜 로그인 (아래 카드에서 관리)</span>
            <span className="text-muted-foreground">{activeSocial.length > 0 ? `활성: ${activeSocial.join(", ")}` : "활성화된 소셜 프로바이더 없음"}</span>
          </div>
        </div>
        {isLockedOut && <div role="alert" className={cn("mt-3 rounded-lg border px-3 py-2 text-xs font-medium", BADGES.danger)}>최소 1개 이상의 사용 가능한 로그인 방식이 켜져 있어야 저장할 수 있습니다.</div>}
        {!isLockedOut && otpNeedsSmtp && <div role="alert" className={cn("mt-3 rounded-lg border px-3 py-2 text-xs font-medium", BADGES.warn)}>이메일 인증 코드(OTP) 로그인을 사용하려면 위에서 유효한 SMTP 설정을 먼저 활성화해 주세요.</div>}
        <div className="mt-4 flex flex-wrap items-center gap-2.5">
          <button type="button" disabled={saveMutation.isPending || isLockedOut || otpNeedsSmtp} onClick={handleSave}
            className="inline-flex h-8 items-center rounded-md border border-primary bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60">
            {saveMutation.isPending ? "저장 중..." : "이메일 · 로그인 설정 저장"}
          </button>
          <FeedbackLine feedback={saveFeedback} />
        </div>
      </section>
    </div>
  );
}
