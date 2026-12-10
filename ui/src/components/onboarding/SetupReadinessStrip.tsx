import { CheckCircle2, Info, ShieldCheck, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  useOnboardingReadiness,
  type OnboardingReadinessSnapshot,
} from "./useOnboardingReadiness";

export interface SetupReadinessStripProps {
  enabled?: boolean;
  className?: string;
}

type PillTone = "pass" | "warn" | "neutral";

interface ReadinessPill {
  id: string;
  label: string;
  tone: PillTone;
}

const PILL_TONE_CLASS: Record<PillTone, string> = {
  pass: "border-[var(--pw-token-success)]/40 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  warn: "border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]",
  neutral: "border-border bg-muted/60 text-muted-foreground",
};

function buildReadinessPills(readiness: OnboardingReadinessSnapshot): ReadinessPill[] {
  const httpsPill: ReadinessPill = readiness.originMismatch
    ? { id: "https-origin", label: "HTTPS · Origin 불일치", tone: "warn" }
    : readiness.httpsOk === false
      ? { id: "https-origin", label: "HTTP 로컬/비보안", tone: "warn" }
      : { id: "https-origin", label: "HTTPS · Origin 일치", tone: "pass" };

  const emailPill: ReadinessPill = readiness.hasEmailDelivery
    ? { id: "email-smtp", label: "이메일(SMTP) 준비됨", tone: "pass" }
    : { id: "email-smtp", label: "이메일(SMTP) 미설정", tone: "neutral" };

  const socialPill: ReadinessPill = readiness.hasSocialAuth
    ? { id: "social-auth", label: "소셜 로그인 활성", tone: "pass" }
    : { id: "social-auth", label: "소셜 로그인 미설정", tone: "neutral" };

  const adapterEntries = Object.values(readiness.adapters ?? {});
  const totalAdapters = adapterEntries.length;
  const readyAdapters = adapterEntries.filter((entry) => entry.registered && entry.envReady).length;
  const adaptersPill: ReadinessPill = {
    id: "local-adapters",
    label: `로컬 어댑터 ${readyAdapters}/${totalAdapters} 준비됨`,
    tone: totalAdapters === 0 ? "neutral" : readyAdapters > 0 ? "pass" : "warn",
  };

  return [httpsPill, emailPill, socialPill, adaptersPill];
}

export function SetupReadinessStrip({ enabled = true, className }: SetupReadinessStripProps) {
  const { readiness, isLoading, unavailable } = useOnboardingReadiness({ enabled });

  if (isLoading) {
    return (
      <div
        role="status"
        aria-live="polite"
        className={cn(
          "flex items-center gap-2 rounded-xl border border-border bg-card/70 px-4 py-2.5 text-xs text-muted-foreground",
          className,
        )}
      >
        <ShieldCheck aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span>인스턴스 환경 준비 상태를 확인하고 있습니다...</span>
      </div>
    );
  }

  if (!enabled || unavailable || !readiness) {
    return (
      <div
        className={cn(
          "flex items-center gap-2 rounded-xl border border-border bg-muted/40 px-4 py-2.5 text-xs text-muted-foreground",
          className,
        )}
      >
        <Info aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span>환경 진단은 관리자 권한에서 표시됩니다</span>
      </div>
    );
  }

  const pills = buildReadinessPills(readiness);

  return (
    <section
      aria-label="인스턴스 환경 준비 상태"
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-card-foreground shadow-xs",
        className,
      )}
    >
      <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
        <ShieldCheck aria-hidden="true" className="size-4 text-[var(--pw-token-accent)]" />
        <span>환경 진단 요약</span>
      </div>

      <ul className="flex flex-wrap items-center gap-2">
        {pills.map((pill) => (
          <li
            key={pill.id}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 tabular-nums text-[11px] font-medium",
              PILL_TONE_CLASS[pill.tone],
            )}
          >
            {pill.tone === "pass" ? (
              <CheckCircle2 aria-hidden="true" className="size-3 shrink-0" />
            ) : pill.tone === "warn" ? (
              <TriangleAlert aria-hidden="true" className="size-3 shrink-0" />
            ) : (
              <Info aria-hidden="true" className="size-3 shrink-0" />
            )}
            <span>{pill.label}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
