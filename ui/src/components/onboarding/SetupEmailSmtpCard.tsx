import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Mail, Send } from "lucide-react";
import {
  instanceSettingsApi, type InstanceAuthMethodsSettings, type InstanceEmailDeliveryPatch,
  type InstanceEmailDeliveryStatus, type TestEmailDeliveryInput,
  type UsageLimitGateGeneralSettings, type UsageLimitGateGeneralSettingsPatch,
} from "@/api/instanceSettings";
import { Input } from "@/components/ui/input";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

interface SmtpDraft { host: string; port: string; secure: boolean; from: string; user: string; password: string }
interface Feedback { kind: "status" | "warning" | "error"; message: string }
export interface SetupEmailSmtpCardProps { settings?: UsageLimitGateGeneralSettings | null; canManageInstanceSettings?: boolean; onSaved?: () => void }

const PRESETS = [
  { id: "gmail", label: "Gmail", host: "smtp.gmail.com", port: 465, secure: true },
  { id: "resend", label: "Resend", host: "smtp.resend.com", port: 465, secure: true },
  { id: "custom", label: "직접 입력", host: "", port: 587, secure: false },
] as const;

const FEEDBACK_CLS = {
  status: "bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  warning: "bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]",
  error: "bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]",
} as const;

const toBaseDraft = (cfg?: InstanceEmailDeliveryStatus): SmtpDraft => ({
  host: cfg?.host ?? "", port: String(cfg?.port ?? 587), secure: cfg?.secure ?? false,
  from: cfg?.from ?? "", user: cfg?.user ?? "", password: "",
});

const Field = ({ id, label, children }: { id: string; label: string; children: ReactNode }) => (
  <div className="space-y-1"><label htmlFor={id} className="text-xs font-medium text-foreground">{label}</label>{children}</div>
);

export function SetupEmailSmtpCard({ settings, canManageInstanceSettings = true, onSaved }: SetupEmailSmtpCardProps) {
  const queryClient = useQueryClient();
  const generalQ = useQuery({
    queryKey: queryKeys.instance.generalSettings, queryFn: () => instanceSettingsApi.getGeneral(),
    enabled: canManageInstanceSettings && settings === undefined, staleTime: 60_000, retry: false,
  });
  const [saved, setSaved] = useState<{ email?: InstanceEmailDeliveryStatus; auth?: InstanceAuthMethodsSettings }>({});
  const [edits, setEdits] = useState<Partial<SmtpDraft> | null>(null);
  const [otpEdit, setOtpEdit] = useState<boolean | null>(null);
  const [testRecipient, setTestRecipient] = useState("");
  const [testFeedback, setTestFeedback] = useState<Feedback | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<Feedback | null>(null);

  const effectiveSettings = settings ?? generalQ.data;
  const emailConfig = saved.email ?? effectiveSettings?.emailDelivery;
  const authConfig = saved.auth ?? effectiveSettings?.authMethods;
  const draft: SmtpDraft = { ...toBaseDraft(emailConfig), ...edits };
  const otpEnabled = otpEdit ?? authConfig?.emailOtp.enabled ?? false;
  const emailPasswordEnabled = authConfig?.emailPassword.enabled ?? true;
  const dirty = edits !== null;
  const parsedPort = Number.parseInt(draft.port, 10);
  const portValid = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535;
  const isSaved = emailConfig?.source === "saved";
  const passwordConfigured = emailConfig?.passwordConfigured === true;
  const tupleChanged = isSaved && passwordConfigured && (
    draft.host.trim().toLowerCase() !== (emailConfig.host ?? "").trim().toLowerCase() ||
    !portValid || parsedPort !== emailConfig.port || draft.secure !== emailConfig.secure ||
    draft.user.trim() !== (emailConfig.user ?? "").trim()
  );
  const canReusePwd = isSaved && passwordConfigured && !emailConfig?.decryptFailed && !tupleChanged;
  const pwdSatisfied = !draft.user.trim() || Boolean(draft.password.trim()) || canReusePwd;

  const patchDraft = (patch: Partial<SmtpDraft>) => { setEdits((prev) => ({ ...(prev ?? {}), ...patch })); setSaveFeedback(null); setTestFeedback(null); };
  const buildPatch = (): InstanceEmailDeliveryPatch => {
    const pwd = draft.password.trim();
    return {
      enabled: true, host: draft.host.trim() || null, port: portValid ? parsedPort : (draft.secure ? 465 : 587),
      secure: draft.secure, from: draft.from.trim() || null, user: draft.user.trim() || null,
      ...(pwd ? { password: pwd } : {}),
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
      setEdits(null); setOtpEdit(null);
      setSaveFeedback(updated?.reloadWarning
        ? { kind: "warning", message: updated.reloadWarning }
        : { kind: "status", message: "SMTP 및 이메일 인증 설정이 저장되어 즉시 반영됐습니다." });
      await Promise.all([
        queryKeys.instance.generalSettings, queryKeys.auth.providers, queryKeys.auth.capabilities, ["instance-settings", "general"],
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
      onSaved?.();
    },
    onError: (err) => setSaveFeedback({ kind: "error", message: err instanceof Error ? err.message : "SMTP 설정 저장에 실패했습니다." }),
  });

  if (!canManageInstanceSettings) {
    return <div className="mt-4 rounded-lg border border-border bg-background/60 p-3.5 text-xs text-muted-foreground">인스턴스 관리자가 설정 화면에서 SMTP 이메일 서버와 인증 코드 로그인(OTP)을 구성할 수 있습니다.</div>;
  }

  const handleTest = () => {
    setTestFeedback(null);
    const recipient = testRecipient.trim();
    if (!dirty && (emailConfig?.source === "saved" || emailConfig?.source === "env") && !emailConfig.decryptFailed) {
      testMutation.mutate(recipient ? { recipientEmail: recipient } : {});
      return;
    }
    const err = !draft.host.trim() || !draft.from.trim() || !portValid
      ? "테스트 메일을 보내려면 SMTP 호스트, 유효한 포트(1~65535), 발신 주소를 입력해 주세요."
      : !pwdSatisfied ? "인증 사용자명이 설정된 경우 SMTP 비밀번호를 입력해 주세요." : null;
    if (err) { setTestFeedback({ kind: "error", message: err }); return; }
    testMutation.mutate({ ...(recipient ? { recipientEmail: recipient } : {}), draft: buildPatch() });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaveFeedback(null);
    const err = !portValid ? "포트는 1~65535 사이의 정수여야 합니다."
      : !draft.host.trim() || !draft.from.trim() ? "SMTP 호스트와 발신 주소를 모두 입력해 주세요."
      : !pwdSatisfied ? "호스트·포트·TLS·사용자명을 변경했거나 저장된 비밀번호가 없어 SMTP 비밀번호를 입력해 주세요." : null;
    if (err) { setSaveFeedback({ kind: "error", message: err }); return; }
    saveMutation.mutate({
      emailDelivery: buildPatch(),
      authMethods: { emailPassword: { enabled: emailPasswordEnabled }, emailOtp: { enabled: otpEnabled } },
    });
  };

  const inputCls = "h-8 rounded-md font-mono text-xs";
  return (
    <form onSubmit={handleSubmit} className="mt-4 space-y-3 rounded-lg border border-border bg-background/60 p-3.5 tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Mail aria-hidden="true" className="size-3.5 text-[var(--pw-token-accent)]" /><span>빠른 SMTP 이메일 서버 설정</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="온보딩 SMTP 프리셋">
          {PRESETS.map((p) => (
            <button key={p.id} type="button" onClick={() => patchDraft({ host: p.host, port: String(p.port), secure: p.secure })}
              className="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-accent">{p.label}</button>
          ))}
        </div>
      </div>
      {emailConfig?.decryptFailed && (
        <p role="alert" className={cn("flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium", FEEDBACK_CLS.error)}>
          <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />저장된 SMTP 비밀번호 복호화에 실패했습니다. 다시 입력해 저장하세요.
        </p>
      )}
      <div className="grid gap-2.5 sm:grid-cols-2">
        <Field id="setup-smtp-host" label="SMTP 호스트"><Input id="setup-smtp-host" value={draft.host} autoComplete="off" placeholder="smtp.gmail.com" className={inputCls} onChange={(e) => patchDraft({ host: e.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field id="setup-smtp-port" label="포트"><Input id="setup-smtp-port" type="number" min={1} max={65535} value={draft.port} className={inputCls} onChange={(e) => patchDraft({ port: e.target.value })} /></Field>
          <div className="flex items-end pb-1">
            <label htmlFor="setup-smtp-secure" className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <input id="setup-smtp-secure" type="checkbox" checked={draft.secure} onChange={(e) => patchDraft({ secure: e.target.checked })} /><span>TLS/SSL</span>
            </label>
          </div>
        </div>
        <Field id="setup-smtp-from" label="발신 주소 (From)"><Input id="setup-smtp-from" type="email" value={draft.from} autoComplete="off" placeholder="noreply@example.com" className={inputCls} onChange={(e) => patchDraft({ from: e.target.value })} /></Field>
        <Field id="setup-smtp-user" label="인증 사용자명 (Username)"><Input id="setup-smtp-user" value={draft.user} autoComplete="off" placeholder="선택 · SMTP 계정" className={inputCls} onChange={(e) => patchDraft({ user: e.target.value })} /></Field>
        <div className="space-y-1 sm:col-span-2">
          <div className="flex items-center gap-2">
            <label htmlFor="setup-smtp-password" className="text-xs font-medium text-foreground">SMTP 비밀번호</label>
            {passwordConfigured && (
              <span className={cn("rounded-full border px-2 py-0.5 text-[11px] font-medium", tupleChanged ? "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]" : "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]")}>
                {tupleChanged ? "재입력 필요" : "저장됨"}
              </span>
            )}
          </div>
          <Input id="setup-smtp-password" type="password" value={draft.password} autoComplete="new-password"
            placeholder={canReusePwd ? "저장됨 — 변경할 때만 새로 입력" : "앱 비밀번호 또는 SMTP 키 입력"} className={inputCls} onChange={(e) => patchDraft({ password: e.target.value })} />
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-card/70 p-2.5">
        <div className="min-w-44 flex-1">
          <Field id="setup-smtp-test-recipient" label="테스트 메일 수신 주소">
            <Input id="setup-smtp-test-recipient" type="email" value={testRecipient} autoComplete="email" placeholder="미입력 시 관리자 세션 이메일" className="h-8 rounded-md text-xs" onChange={(e) => setTestRecipient(e.target.value)} />
          </Field>
        </div>
        <button type="button" disabled={testMutation.isPending} onClick={handleTest}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50">
          <Send aria-hidden="true" className="size-3.5" /><span>{testMutation.isPending ? "발송 중..." : "테스트 메일 보내기"}</span>
        </button>
      </div>
      {testFeedback && <p role={testFeedback.kind === "status" ? "status" : "alert"} className={cn("rounded-lg px-3 py-2 text-xs font-medium", FEEDBACK_CLS[testFeedback.kind])}>{testFeedback.message}</p>}
      <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card/70 px-3 py-2">
        <div className="space-y-0.5">
          <label htmlFor="setup-smtp-otp-enabled" className="text-xs font-semibold text-foreground">이메일 인증 코드 로그인 (OTP)</label>
          <p className="text-[11px] text-muted-foreground">비밀번호 없이 6자리 일회용 이메일 코드로 로그인하도록 허용합니다.</p>
        </div>
        <input id="setup-smtp-otp-enabled" type="checkbox" checked={otpEnabled} disabled={saveMutation.isPending} onChange={(e) => { setOtpEdit(e.target.checked); setSaveFeedback(null); }} />
      </div>
      <button type="submit" disabled={saveMutation.isPending}
        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-foreground px-4 text-xs font-medium text-background transition-colors duration-150 hover:bg-foreground/90 disabled:opacity-50">
        {saveMutation.isPending ? "저장 중..." : "저장하고 메일 발송 켜기"}
      </button>
      {saveFeedback && <p role={saveFeedback.kind === "status" ? "status" : "alert"} className={cn("rounded-lg px-3 py-2 text-xs font-medium", FEEDBACK_CLS[saveFeedback.kind])}>{saveFeedback.message}</p>}
    </form>
  );
}
