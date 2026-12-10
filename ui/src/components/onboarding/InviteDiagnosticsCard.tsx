import { CheckCircle2, Info, ShieldCheck, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  useOnboardingReadiness,
  type OnboardingReadinessSnapshot,
} from "./useOnboardingReadiness";

export interface InviteDiagnosticsCardProps {
  readiness?: OnboardingReadinessSnapshot | null;
  enabled?: boolean;
  className?: string;
}

const TONE_CLASS = {
  pass: "border-[var(--pw-token-success)]/40 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  warn: "border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]",
  fail: "border-[var(--pw-token-danger)]/40 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]",
} as const;

function buildRecoveryHints(readiness: OnboardingReadinessSnapshot): string[] {
  const hints: string[] = [];
  if (readiness.originMismatch) {
    hints.push("PAPERWORK_PUBLIC_URL과 리버스 프록시 Origin 설정을 일치시켜 초대 링크 오류를 방지하세요.");
  }
  if (readiness.httpsOk === false) {
    hints.push("운영 환경에서는 HTTPS(TLS)를 활성화해 초대 토큰이 평문으로 전송되지 않도록 하세요.");
  }
  const summary = readiness.inviteSummary;
  if (summary && summary.expired > 0 && summary.active === 0) {
    hints.push("활성 초대가 없고 만료된 초대만 남아 있습니다. 팀원 초대를 새로 발급하세요.");
  }
  for (const check of readiness.checks ?? []) {
    if (check.level !== "pass") {
      hints.push(check.hint ? `${check.message} — ${check.hint}` : check.message);
    }
  }
  return Array.from(new Set(hints));
}

export function InviteDiagnosticsCard({
  readiness: providedReadiness,
  enabled = true,
  className,
}: InviteDiagnosticsCardProps) {
  const hookResult = useOnboardingReadiness({
    enabled: enabled && providedReadiness === undefined,
  });

  const readiness = providedReadiness !== undefined ? providedReadiness : hookResult.readiness;
  const isLoading = providedReadiness === undefined && hookResult.isLoading;

  if (isLoading) {
    return (
      <div role="status" aria-live="polite" className={cn("flex items-center gap-2 rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground shadow-xs", className)}>
        <ShieldCheck aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span>초대 및 인스턴스 보안 진단을 불러오는 중입니다...</span>
      </div>
    );
  }

  if (!readiness) {
    return (
      <section aria-label="초대 및 보안 진단" className={cn("rounded-xl border border-border bg-muted/40 p-4 text-xs text-muted-foreground", className)}>
        <div className="flex items-center gap-2 font-medium text-foreground">
          <Info aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span>초대 및 보안 진단을 표시할 수 없습니다</span>
        </div>
        <p className="mt-1.5 text-pretty leading-5 text-muted-foreground">
          인스턴스 관리자 권한으로 로그인했는지 확인하거나, 잠시 후 다시 시도하세요.
        </p>
      </section>
    );
  }

  const counts = readiness.inviteSummary ?? { active: 0, accepted: 0, expired: 0, revoked: 0 };
  const originTone = readiness.originMismatch || readiness.httpsOk === false ? "warn" : "pass";
  const originLabel = readiness.originMismatch
    ? "Origin 불일치 감지"
    : readiness.httpsOk === false
      ? "HTTP 환경 (HTTPS 권장)"
      : "HTTPS · Origin 정상";
  const hints = buildRecoveryHints(readiness);

  const metrics = [
    { id: "active", label: "활성 초대", value: counts.active },
    { id: "accepted", label: "수락 완료", value: counts.accepted },
    { id: "expired", label: "만료됨", value: counts.expired },
    { id: "revoked", label: "취소됨", value: counts.revoked },
  ] as const;

  return (
    <section
      aria-label="초대 및 보안 진단"
      className={cn(
        "rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs tabular-nums",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <ShieldCheck aria-hidden="true" className="size-4 text-[var(--pw-token-accent)]" />
          <span>초대 상태 · 보안 진단</span>
        </div>
        <span className={cn("inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium", TONE_CLASS[originTone])}>
          {originTone === "pass" ? (
            <CheckCircle2 aria-hidden="true" className="size-3 shrink-0" />
          ) : (
            <TriangleAlert aria-hidden="true" className="size-3 shrink-0" />
          )}
          <span>{originLabel}</span>
        </span>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {metrics.map((item) => (
          <div key={item.id} className="rounded-lg border border-border bg-muted/50 px-3 py-2">
            <dt className="text-[11px] text-muted-foreground">{item.label}</dt>
            <dd data-testid={`invite-count-${item.id}`} className="mt-0.5 text-base font-semibold text-foreground">
              {item.value}
            </dd>
          </div>
        ))}
      </dl>

      {hints.length > 0 && (
        <ul className="mt-3 space-y-1.5 rounded-lg border border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] p-3 text-xs text-[var(--pw-token-warning-text)]">
          {hints.map((hint) => (
            <li key={hint} className="flex items-start gap-1.5 text-pretty leading-5">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span>{hint}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
