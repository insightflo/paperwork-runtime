import { ArrowRight, CheckCircle2, LayoutDashboard, RotateCcw, Sparkles, Workflow } from "lucide-react";
import { normalizeCompanyPrefix } from "@/lib/company-routes";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

export interface SetupCompleteCardProps {
  companyName?: string | null;
  companyPrefix?: string | null;
  onReviewSteps: () => void;
  className?: string;
}

function buildCompanyPath(prefix: string | null | undefined, suffix: string): string {
  const trimmed = prefix?.trim();
  return trimmed ? `/${normalizeCompanyPrefix(trimmed)}${suffix}` : suffix;
}

export function SetupCompleteCard({
  companyName,
  companyPrefix,
  onReviewSteps,
  className,
}: SetupCompleteCardProps) {
  const dashboardPath = buildCompanyPath(companyPrefix, "/dashboard");
  const missionsPath = buildCompanyPath(companyPrefix, "/missions");
  const workflowsPath = buildCompanyPath(companyPrefix, "/workflows");
  const workspaceLabel = companyName?.trim() ? `${companyName.trim()} 워크스페이스` : "워크스페이스";

  return (
    <section
      aria-labelledby="setup-complete-heading"
      className={cn(
        "flex flex-col justify-between rounded-xl border border-[var(--pw-token-success)]/40 bg-card p-6 text-card-foreground shadow-xs",
        className,
      )}
    >
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--pw-token-success-soft)] px-3 py-1 text-xs font-semibold text-[var(--pw-token-success-text)]">
            <CheckCircle2 aria-hidden="true" className="size-3.5" />
            <span className="tabular-nums">5 / 5 설정 완료</span>
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--pw-token-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--pw-token-accent-text)]">
            <Sparkles aria-hidden="true" className="size-3" />
            <span>운영 준비됨</span>
          </span>
        </div>

        <h2
          id="setup-complete-heading"
          className="mt-4 text-balance text-lg font-semibold text-foreground"
        >
          초기 설정이 모두 완료되었습니다
        </h2>
        <p className="mt-1.5 text-pretty text-sm text-muted-foreground">
          {workspaceLabel}의 인증, 에이전트, 첫 작업, 팀 구성이 준비되었습니다. 이제 대시보드나 미션 보드에서 바로 운영을 시작할 수 있습니다.
        </p>

        <div className="mt-5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <Link
            to={dashboardPath}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-semibold text-background transition-colors duration-150 hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <LayoutDashboard aria-hidden="true" className="size-3.5 shrink-0" />
            <span>대시보드 열기</span>
          </Link>
          <Link
            to={missionsPath}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>미션 보드</span>
            <ArrowRight aria-hidden="true" className="size-3.5 shrink-0" />
          </Link>
          <Link
            to={workflowsPath}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Workflow aria-hidden="true" className="size-3.5 shrink-0" />
            <span>워크플로</span>
          </Link>
        </div>
      </div>

      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
        <p className="text-pretty text-xs text-muted-foreground">
          언제든 좌측 단계를 선택해 세부 설정을 다시 점검할 수 있습니다.
        </p>
        <button
          type="button"
          onClick={onReviewSteps}
          className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RotateCcw aria-hidden="true" className="size-3.5" />
          <span>설정 단계 다시 보기</span>
        </button>
      </div>
    </section>
  );
}
