import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Bot, Building2, Check, CheckCircle2, Copy, ExternalLink, KeyRound, Rocket, ShieldCheck, Users } from "lucide-react";
import type { SocialAuthProvider } from "@/api/auth";
import { SetupEmailSmtpCard } from "@/components/onboarding/SetupEmailSmtpCard";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useOptionalDialog } from "@/context/DialogContext";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import {
  saveGoogleOAuthQuickSetup, saveSetupChecklistFlag,
  type WorkspaceSetupStep, type WorkspaceSetupStepId,
} from "@/lib/workspace-setup-steps";

export interface SetupStepGuidePanelProps {
  step: WorkspaceSetupStep;
  canManageInstanceSettings: boolean;
  socialProviders: ReadonlyArray<SocialAuthProvider>;
  selectedCompanyId: string | null;
  onAdvanceNext?: () => void;
}

const STEP_GUIDES: Record<Exclude<WorkspaceSetupStepId, "auth">, { badge: string; heading: string; summary: string; bullets: [string, string, string] }> = {
  workspace: {
    badge: "1단계 · 작업 공간", heading: "첫 워크스페이스 만들기",
    summary: "회사 단위로 에이전트, 미션, 승인 규칙과 예산을 독립 관리합니다.",
    bullets: ["워크스페이스 이름과 기본 언어를 입력해 새 공간을 생성합니다.", "생성 직후 회사 전용 URL 프리픽스가 자동으로 부여됩니다.", "좌측 레일에서 언제든 여러 워크스페이스를 전환할 수 있습니다."],
  },
  agent: {
    badge: "3단계 · AI 에이전트", heading: "첫 AI 에이전트 연결하기",
    summary: "실제 코딩·리서치·운영 작업을 수행할 AI 에이전트와 런타임을 등록합니다.",
    bullets: ["에이전트 역할과 실행 런타임 어댑터를 선택합니다.", "연결된 프로바이더 인증 상태를 확인해 첫 실행 오류를 예방합니다.", "등록 후 지시서·도구·승인 권한을 세밀하게 조정할 수 있습니다."],
  },
  mission: {
    badge: "4단계 · 미션 & 거버넌스", heading: "첫 미션 실행 및 승인 규칙 점검",
    summary: "첫 미션을 등록하고 중요한 변경이 사람 승인을 거치도록 규칙을 확인합니다.",
    bullets: ["목표가 분명한 첫 미션 또는 작업을 만들어 담당 에이전트에 배정합니다.", "워크스페이스 설정에서 예산 상한과 승인 게이트를 검토합니다.", "실행 로그와 비용이 실시간으로 기록되어 투명하게 추적됩니다."],
  },
  team: {
    badge: "5단계 · 협업 & 권한", heading: "팀원 초대 및 권한 확인",
    summary: "함께 일할 운영자·리뷰어를 초대하고 역할별 접근 범위를 설정합니다.",
    bullets: ["접근 관리 화면에서 초대 링크를 발급하거나 기존 사용자를 추가합니다.", "Owner · Admin · Member · Viewer 역할로 민감한 변경을 통제합니다.", "혼자 사용하는 환경이라면 아래 버튼으로 바로 완료 처리할 수 있습니다."],
  },
};

const PRIMARY_BTN = "inline-flex h-9 items-center gap-1.5 rounded-full bg-foreground px-4 text-xs font-medium text-background transition-colors duration-150 hover:bg-foreground/90 disabled:opacity-50";
const OUTLINE_BTN = "inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-background px-3.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent disabled:opacity-50";

function CopyableRow({ label, value, copied, onCopy }: { label: string; value: string; copied: boolean; onCopy: () => void }) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2">
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{value}</code>
        <button type="button" onClick={onCopy} aria-label={`${label} 복사`} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground hover:bg-accent">
          {copied ? <Check className="size-3.5 text-[var(--pw-token-success)]" /> : <Copy className="size-3.5" />}
          <span>{copied ? "복사됨" : "복사"}</span>
        </button>
      </div>
    </div>
  );
}

export function SetupStepGuidePanel({ step, canManageInstanceSettings, socialProviders, selectedCompanyId, onAdvanceNext }: SetupStepGuidePanelProps) {
  const queryClient = useQueryClient();
  const dialog = useOptionalDialog();
  const [authTab, setAuthTab] = useState<"google" | "email">("google");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [copiedField, setCopiedField] = useState<"origin" | "callback" | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost:3100";
  const callbackUri = `${origin}/api/auth/callback/google`;
  const hasGoogle = socialProviders.some((p) => p.id === "google");

  async function invalidateCaches() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.auth.providers }),
      queryClient.invalidateQueries({ queryKey: queryKeys.auth.capabilities }),
      queryClient.invalidateQueries({ queryKey: queryKeys.instance.generalSettings }),
      queryClient.invalidateQueries({ queryKey: ["instance-settings", "general"] }),
    ]);
  }

  async function handleCopy(field: "origin" | "callback", value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 1800);
    } catch {
      setFeedback({ kind: "error", text: "클립보드 복사에 실패했습니다. 주소를 직접 복사해 주세요." });
    }
  }

  async function handleSaveGoogle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!clientId.trim() || !clientSecret.trim()) {
      setFeedback({ kind: "error", text: "Google Client ID와 Client Secret을 모두 입력해 주세요." });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      await saveGoogleOAuthQuickSetup({ clientId, clientSecret });
      await invalidateCaches();
      setClientSecret("");
      setFeedback({ kind: "success", text: "재시작 없이 로그인 화면에 즉시 반영됐습니다." });
    } catch (err) {
      setFeedback({ kind: "error", text: err instanceof Error ? err.message : "Google OAuth 저장에 실패했습니다." });
    } finally {
      setSaving(false);
    }
  }

  async function handleSkipFlag(patch: { skipSocialAuth?: boolean; skipTeamInvite?: boolean }, message: string) {
    setSaving(true);
    setFeedback(null);
    try {
      await saveSetupChecklistFlag(patch, canManageInstanceSettings);
      await invalidateCaches();
      setFeedback({ kind: "success", text: message });
      onAdvanceNext?.();
    } catch (err) {
      setFeedback({ kind: "error", text: err instanceof Error ? err.message : "설정 저장에 실패했습니다." });
    } finally {
      setSaving(false);
    }
  }

  const feedbackBanner = feedback ? (
    <p role={feedback.kind === "error" ? "alert" : "status"} className={feedback.kind === "success" ? "mt-3 rounded-lg bg-[var(--pw-token-success-soft)] px-3 py-2 text-xs font-medium text-[var(--pw-token-success-text)]" : "mt-3 rounded-lg bg-[var(--pw-token-danger-soft)] px-3 py-2 text-xs font-medium text-[var(--pw-token-danger-text)]"}>
      {feedback.text}
    </p>
  ) : null;

  const doneBadge = step.completed ? (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--pw-token-success-soft)] px-2.5 py-0.5 text-xs font-medium text-[var(--pw-token-success-text)]">
      <CheckCircle2 aria-hidden="true" className="size-3.5" />완료
    </span>
  ) : null;

  if (step.id === "auth") {
    const tabCls = (active: boolean) => `rounded-md px-3 py-1.5 text-xs transition-colors ${active ? "bg-card font-semibold text-foreground shadow-xs" : "font-medium text-muted-foreground hover:text-foreground"}`;
    return (
      <section aria-labelledby="setup-guide-heading" className="rounded-xl border border-border bg-card p-5 text-card-foreground shadow-xs">
        <div className="flex items-start justify-between gap-3">
          <div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--pw-token-accent-soft)] px-2.5 py-0.5 text-xs font-medium text-[var(--pw-token-accent-text)]">
              <KeyRound aria-hidden="true" className="size-3.5" />2단계 · 로그인 · 이메일 설정
            </span>
            <h2 id="setup-guide-heading" className="mt-2 text-balance text-base font-semibold text-foreground">
              {authTab === "email" ? "SMTP 메일 서버와 이메일 코드 로그인(OTP) 연결" : "3단계로 Google OAuth 빠르게 연결하기"}
            </h2>
            <p className="mt-1 text-pretty text-xs text-muted-foreground">
              {authTab === "email"
                ? "SMTP를 연결하면 비밀번호 재설정 메일과 6자리 이메일 인증 코드 로그인을 바로 사용할 수 있습니다."
                : hasGoogle ? "Google 소셜 로그인이 활성화되어 있습니다. 필요 시 자격 증명을 갱신할 수 있습니다." : "키를 저장하면 서버를 재시작하지 않고 로그인 화면에 즉시 반영됩니다."}
            </p>
          </div>
          {doneBadge}
        </div>
        <div role="group" aria-label="인증 가이드 전환" className="mt-3 grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/50 p-1">
          <button type="button" aria-pressed={authTab === "email"} onClick={() => setAuthTab("email")} className={tabCls(authTab === "email")}>이메일 서버 · 코드 로그인</button>
          <button type="button" aria-pressed={authTab === "google"} onClick={() => setAuthTab("google")} className={tabCls(authTab === "google")}>Google 소셜 로그인</button>
        </div>

        {authTab === "email" ? (
          <SetupEmailSmtpCard canManageInstanceSettings={canManageInstanceSettings} />
        ) : (
          <ol className="mt-4 space-y-3 text-xs">
          <li className="space-y-2 rounded-lg border border-border bg-background/60 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-foreground">① Google Cloud Console OAuth 클라이언트 생성</span>
              <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-[var(--pw-token-accent-text)] hover:underline">
                <span>콘솔 열기</span><ExternalLink aria-hidden="true" className="size-3" />
              </a>
            </div>
            <CopyableRow label="Authorized JavaScript Origin" value={origin} copied={copiedField === "origin"} onCopy={() => handleCopy("origin", origin)} />
          </li>
          <li className="space-y-2 rounded-lg border border-border bg-background/60 p-3.5">
            <div className="font-semibold text-foreground">② Authorized Redirect URI 등록</div>
            <CopyableRow label="Callback URI" value={callbackUri} copied={copiedField === "callback"} onCopy={() => handleCopy("callback", callbackUri)} />
          </li>
          <li className="space-y-3 rounded-lg border border-border bg-background/60 p-3.5">
            <div className="font-semibold text-foreground">③ Client ID &amp; Client Secret 입력</div>
            {canManageInstanceSettings ? (
              <form onSubmit={handleSaveGoogle} className="space-y-2.5">
                <div className="space-y-1">
                  <Label htmlFor="setup-google-client-id" className="text-xs">Client ID</Label>
                  <Input id="setup-google-client-id" value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="xxxx.apps.googleusercontent.com" autoComplete="off" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="setup-google-client-secret" className="text-xs">Client Secret</Label>
                  <Input id="setup-google-client-secret" type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} placeholder="GOCSPX-..." autoComplete="off" />
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button type="submit" disabled={saving} className={PRIMARY_BTN}>{saving ? "저장 중..." : "저장하고 Google 로그인 켜기"}</button>
                  <button type="button" disabled={saving} onClick={() => handleSkipFlag({ skipSocialAuth: true }, "이메일 로그인만 사용하도록 기록했습니다.")} className="inline-flex h-9 items-center rounded-full px-3 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50">
                    지금은 이메일 로그인만 사용
                  </button>
                </div>
              </form>
            ) : (
              <div className="space-y-2.5">
                <p className="text-pretty text-xs text-muted-foreground">인스턴스 관리자가 설정 화면에서 Google OAuth를 켤 수 있습니다.</p>
                <button type="button" disabled={saving} onClick={() => handleSkipFlag({ skipSocialAuth: true }, "이메일 로그인만 사용 확인으로 기록했습니다.")} className={OUTLINE_BTN}>이메일 로그인만 사용 확인</button>
              </div>
            )}
          </li>
        </ol>
        )}

        {authTab === "google" && feedbackBanner}

        <div className="mt-4 flex items-center justify-between border-t border-border pt-3 text-xs">
          <span className="text-muted-foreground">GitHub · Microsoft · OIDC도 함께 설정할 수 있습니다.</span>
          <Link to="/instance/settings/general?tab=auth" className="inline-flex items-center gap-1 font-medium text-foreground hover:underline">
            <span>고급 인증 설정</span><ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
        </div>
      </section>
    );
  }

  const guide = STEP_GUIDES[step.id];
  const StepIcon = step.id === "workspace" ? Building2 : step.id === "agent" ? Bot : step.id === "mission" ? Rocket : Users;

  return (
    <section aria-labelledby="setup-guide-heading" className="flex flex-col justify-between rounded-xl border border-border bg-card p-5 text-card-foreground shadow-xs">
      <div>
        <div className="flex items-start justify-between gap-3">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground">
            <StepIcon aria-hidden="true" className="size-3.5" />{guide.badge}
          </span>
          {doneBadge}
        </div>
        <h2 id="setup-guide-heading" className="mt-3 text-balance text-base font-semibold text-foreground">{guide.heading}</h2>
        <p className="mt-1 text-pretty text-xs text-muted-foreground">{guide.summary}</p>
        <div className="mt-3 rounded-lg border border-border bg-background/60 px-3.5 py-2.5 text-xs text-muted-foreground">
          현재 상태: <span className="font-medium text-foreground">{step.subtitle}</span>
        </div>
        <ul className="mt-4 space-y-2.5">
          {guide.bullets.map((bullet, idx) => (
            <li key={bullet} className="flex items-start gap-2.5 text-xs text-foreground">
              <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-muted tabular-nums text-[11px] font-semibold text-muted-foreground">{idx + 1}</span>
              <span className="text-pretty leading-relaxed">{bullet}</span>
            </li>
          ))}
        </ul>
        {feedbackBanner}
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-2.5 border-t border-border pt-4">
        {step.id === "workspace" && (dialog ? (
          <button type="button" onClick={() => dialog.openOnboarding({ initialStep: 1 })} className={PRIMARY_BTN}><span>워크스페이스 마법사 열기</span><ArrowRight aria-hidden="true" className="size-3.5" /></button>
        ) : (
          <Link to="/companies" className={PRIMARY_BTN}><span>워크스페이스 관리로 이동</span><ArrowRight aria-hidden="true" className="size-3.5" /></Link>
        ))}
        {step.id === "agent" && (
          <>
            {dialog && <button type="button" onClick={() => dialog.openOnboarding({ initialStep: 2, companyId: selectedCompanyId ?? undefined })} className={PRIMARY_BTN}><span>에이전트 온보딩 시작</span><ArrowRight aria-hidden="true" className="size-3.5" /></button>}
            <Link to="/agents" className={OUTLINE_BTN}>에이전트 목록 열기</Link>
          </>
        )}
        {step.id === "mission" && (
          <>
            <Link to="/missions" className={PRIMARY_BTN}><span>미션 보드로 이동</span><ArrowRight aria-hidden="true" className="size-3.5" /></Link>
            <Link to="/company/settings" className={OUTLINE_BTN}><ShieldCheck aria-hidden="true" className="size-3.5" />승인·거버넌스 규칙</Link>
          </>
        )}
        {step.id === "team" && (
          <>
            <Link to="/access" className={PRIMARY_BTN}><span>팀원 초대 및 권한 관리</span><ArrowRight aria-hidden="true" className="size-3.5" /></Link>
            <button type="button" disabled={saving} onClick={() => handleSkipFlag({ skipTeamInvite: true }, "단독 사용으로 완료 처리했습니다.")} className={OUTLINE_BTN}>혼자 사용 중(완료 처리)</button>
          </>
        )}
      </div>
    </section>
  );
}
