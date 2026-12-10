import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, CheckCircle2, Sparkles, X } from "lucide-react";
import { normalizeCompanyPrefix } from "@/lib/company-routes";
import { cn } from "@/lib/utils";
import { useWorkspaceSetupProgress } from "@/lib/workspace-setup-steps";

export const DASHBOARD_BANNER_DISMISSED_KEY = "paperwork.setup.dashboardBannerDismissed.v1";

function readBannerDismissed(): boolean {
  try { return window.localStorage.getItem(DASHBOARD_BANNER_DISMISSED_KEY) === "true"; } catch { return false; }
}

function writeBannerDismissed(): void {
  try { window.localStorage.setItem(DASHBOARD_BANNER_DISMISSED_KEY, "true"); } catch { /* ignore */ }
}

function buildGetStartedPath(issuePrefix: string | null | undefined): string {
  const normalized = issuePrefix?.trim();
  return normalized ? `/${normalizeCompanyPrefix(normalized)}/get-started` : "/get-started";
}

export interface SidebarSetupProgressProps { className?: string; onNavigate?: () => void; }

export function SidebarSetupProgress({ className, onNavigate }: SidebarSetupProgressProps) {
  const progress = useWorkspaceSetupProgress();
  if (progress.isComplete) return null;

  const nextStep = progress.steps.find((s) => s.id === progress.nextActiveStepId) ?? progress.steps[0];
  const ratio = Math.max(0, Math.min(1, progress.progressPercent / 100));
  const href = buildGetStartedPath(progress.selectedCompany?.issuePrefix);

  return (
    <Link
      to={href}
      onClick={onNavigate}
      className={cn(
        "block rounded-lg border border-border bg-card px-3 py-2.5 text-card-foreground shadow-xs transition-colors duration-150 hover:border-foreground/25 hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Sparkles aria-hidden="true" className="size-3.5 text-[var(--pw-token-accent)]" />
          <span>초기 설정</span>
        </span>
        <span className="tabular-nums text-[11px] font-medium text-muted-foreground">
          {progress.completedCount}/{progress.totalCount}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="초기 설정 진행률"
        aria-valuenow={progress.completedCount}
        aria-valuemin={0}
        aria-valuemax={progress.totalCount}
        className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full w-full origin-left rounded-full bg-[var(--pw-token-success)] transition-transform duration-200 ease-out"
          style={{ transform: `scaleX(${ratio})` }}
        />
      </div>
      {nextStep && (
        <p className="mt-1.5 truncate text-[11px] text-muted-foreground">다음: {nextStep.title}</p>
      )}
    </Link>
  );
}

export interface DashboardSetupBannerProps { className?: string; }

export function DashboardSetupBanner({ className }: DashboardSetupBannerProps) {
  const progress = useWorkspaceSetupProgress();
  const [dismissed, setDismissed] = useState(readBannerDismissed);
  if (progress.isComplete || dismissed) return null;

  const nextStep = progress.steps.find((s) => s.id === progress.nextActiveStepId) ?? progress.steps[0];
  const ratio = Math.max(0, Math.min(1, progress.progressPercent / 100));
  const href = buildGetStartedPath(progress.selectedCompany?.issuePrefix);

  function handleDismiss() {
    writeBannerDismissed();
    setDismissed(true);
  }

  return (
    <aside
      aria-label="워크스페이스 초기 설정 안내"
      className={cn(
        "flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3.5 text-card-foreground shadow-xs sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <CheckCircle2 aria-hidden="true" className="size-4 text-[var(--pw-token-success)]" />
            <span className="tabular-nums">
              워크스페이스 설정 {progress.completedCount} / {progress.totalCount} 완료
            </span>
          </span>
          {nextStep && (
            <span className="truncate text-xs text-muted-foreground">다음 단계: {nextStep.title}</span>
          )}
        </div>
        <div
          role="progressbar"
          aria-label="워크스페이스 설정 진행률"
          aria-valuenow={progress.completedCount}
          aria-valuemin={0}
          aria-valuemax={progress.totalCount}
          className="h-1.5 w-full max-w-md overflow-hidden rounded-full bg-muted"
        >
          <div
            className="h-full w-full origin-left rounded-full bg-[var(--pw-token-success)] transition-transform duration-200 ease-out"
            style={{ transform: `scaleX(${ratio})` }}
          />
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Link
          to={href}
          className="inline-flex h-8 items-center gap-1.5 rounded-full bg-foreground px-3.5 text-xs font-medium text-background transition-colors duration-150 hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span>계속 설정하기</span>
          <ArrowRight aria-hidden="true" className="size-3.5" />
        </Link>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="설정 배너 닫기"
          className="inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>
    </aside>
  );
}
