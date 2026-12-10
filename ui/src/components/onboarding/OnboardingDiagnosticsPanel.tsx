import { useState } from "react";
import { Check, CheckCircle2, ChevronDown, ChevronUp, Copy, Info, RefreshCw, Stethoscope, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { InviteDiagnosticsCard } from "./InviteDiagnosticsCard";
import { useOnboardingReadiness, type OnboardingReadinessSnapshot } from "./useOnboardingReadiness";

export interface OnboardingDiagnosticsPanelProps {
  readiness?: OnboardingReadinessSnapshot | null;
  defaultOpen?: boolean;
  className?: string;
}

type CheckTone = "pass" | "warn" | "neutral";
interface SummaryCheckItem { id: string; label: string; value: string; tone: CheckTone; }

const TONE_CLASS: Record<CheckTone, string> = {
  pass: "border-[var(--pw-token-success)]/40 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  warn: "border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]",
  neutral: "border-border bg-muted/50 text-muted-foreground",
};

export function buildSafeDiagnosticsPayload(readiness: OnboardingReadinessSnapshot | null) {
  if (!readiness) {
    return { schema: "paperwork.onboarding.diagnostics.v1", available: false, reason: "readiness_unavailable" };
  }
  const adapters = Object.fromEntries(
    Object.entries(readiness.adapters ?? {}).map(([key, entry]) => [key, { registered: Boolean(entry.registered), envReady: Boolean(entry.envReady) }]),
  );
  return {
    schema: "paperwork.onboarding.diagnostics.v1",
    available: true,
    ok: Boolean(readiness.ok),
    httpsOk: readiness.httpsOk ?? null,
    originMismatch: Boolean(readiness.originMismatch),
    hasEmailDelivery: Boolean(readiness.hasEmailDelivery),
    hasSocialAuth: Boolean(readiness.hasSocialAuth),
    adapters,
    inviteSummary: readiness.inviteSummary
      ? { active: Number(readiness.inviteSummary.active) || 0, accepted: Number(readiness.inviteSummary.accepted) || 0, expired: Number(readiness.inviteSummary.expired) || 0, revoked: Number(readiness.inviteSummary.revoked) || 0 }
      : null,
    checks: (readiness.checks ?? []).map((c) => ({ code: String(c.code), level: c.level, message: String(c.message), ...(c.hint ? { hint: String(c.hint) } : {}) })),
  };
}

function buildSummaryChecks(readiness: OnboardingReadinessSnapshot): SummaryCheckItem[] {
  const entries = Object.values(readiness.adapters ?? {});
  const readyCount = entries.filter((item) => item.registered && item.envReady).length;
  return [
    { id: "api-health", label: "API 상태", value: readiness.ok ? "정상 응답" : "점검 필요", tone: readiness.ok ? "pass" : "warn" },
    {
      id: "https-origin",
      label: "HTTPS · 프록시 Origin",
      value: readiness.originMismatch ? "Origin 불일치" : readiness.httpsOk === false ? "HTTP (HTTPS 권장)" : "일치 · 정상",
      tone: readiness.originMismatch || readiness.httpsOk === false ? "warn" : "pass",
    },
    { id: "smtp-readiness", label: "이메일(SMTP)", value: readiness.hasEmailDelivery ? "발송 준비됨" : "미설정 (선택)", tone: readiness.hasEmailDelivery ? "pass" : "neutral" },
    { id: "adapter-readiness", label: "어댑터 준비 상태", value: `${readyCount}/${entries.length} 준비됨`, tone: entries.length === 0 ? "neutral" : readyCount > 0 ? "pass" : "warn" },
  ];
}

export function OnboardingDiagnosticsPanel({
  readiness: providedReadiness,
  defaultOpen = false,
  className,
}: OnboardingDiagnosticsPanelProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const hookResult = useOnboardingReadiness({ enabled: providedReadiness === undefined && open });
  const readiness = providedReadiness !== undefined ? providedReadiness : hookResult.readiness;
  const isLoading = providedReadiness === undefined && open && hookResult.isLoading;

  async function handleCopyJson() {
    try {
      const json = JSON.stringify(buildSafeDiagnosticsPayload(readiness), null, 2);
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) await navigator.clipboard.writeText(json);
      setCopied(true);
      setStatusMessage("비밀정보가 제외된 진단 JSON을 복사했습니다.");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setStatusMessage("진단 JSON 복사에 실패했습니다. 브라우저 클립보드 권한을 확인해 주세요.");
    }
  }

  return (
    <section
      aria-labelledby="onboarding-diagnostics-heading"
      className={cn("rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-[var(--pw-token-accent)]">
            <Stethoscope aria-hidden="true" className="size-4" />
          </span>
          <div>
            <h2 id="onboarding-diagnostics-heading" className="text-balance text-sm font-semibold text-foreground">
              인앱 환경 진단 (Doctor)
            </h2>
            <p className="mt-0.5 text-pretty text-xs text-muted-foreground">
              API 상태, HTTPS·프록시 Origin, SMTP, 어댑터 및 초대 보안을 읽기 전용으로 점검합니다.
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-expanded={open}
          aria-controls="onboarding-diagnostics-body"
          onClick={() => setOpen((prev) => !prev)}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span>{open ? "진단 접기" : "진단 펼치기"}</span>
          {open ? <ChevronUp aria-hidden="true" className="size-3.5" /> : <ChevronDown aria-hidden="true" className="size-3.5" />}
        </button>
      </div>

      {open && (
        <div id="onboarding-diagnostics-body" className="mt-4 space-y-3 border-t border-border pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">읽기 전용 · API 키 및 초대 토큰 미포함</span>
            <div className="flex flex-wrap items-center gap-2">
              {providedReadiness === undefined && hookResult.refetch && (
                <button
                  type="button"
                  onClick={() => void hookResult.refetch?.()}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <RefreshCw aria-hidden="true" className="size-3" />
                  <span>다시 확인</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleCopyJson()}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {copied ? <Check aria-hidden="true" className="size-3.5 text-[var(--pw-token-success)]" /> : <Copy aria-hidden="true" className="size-3.5" />}
                <span>{copied ? "복사됨" : "진단 JSON 복사"}</span>
              </button>
            </div>
          </div>

          {isLoading ? (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground">
              <Info aria-hidden="true" className="size-3.5 shrink-0" />
              <span>인스턴스 환경 진단 정보를 불러오는 중입니다...</span>
            </div>
          ) : readiness ? (
            <dl className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4 tabular-nums">
              {buildSummaryChecks(readiness).map((item) => (
                <div key={item.id} className={cn("rounded-lg border px-3 py-2.5", TONE_CLASS[item.tone])}>
                  <dt className="flex items-center gap-1.5 text-[11px] font-medium">
                    {item.tone === "pass" ? <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" /> : item.tone === "warn" ? <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" /> : <Info aria-hidden="true" className="size-3.5 shrink-0" />}
                    <span>{item.label}</span>
                  </dt>
                  <dd className="mt-1 text-xs font-semibold">{item.value}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground">
              <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <p className="text-pretty leading-5">
                상세 환경 진단은 인스턴스 관리자 권한으로 로그인했거나 진단 API가 활성화된 환경에서 표시됩니다.
              </p>
            </div>
          )}

          <InviteDiagnosticsCard readiness={readiness} />
          <p role="status" aria-live="polite" className={cn("text-xs text-[var(--pw-token-success-text)]", !statusMessage && "sr-only")}>
            {statusMessage}
          </p>
        </div>
      )}
    </section>
  );
}
