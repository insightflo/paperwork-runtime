import { ArrowRight, Check, ChevronRight, RotateCcw, Undo2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { WorkspaceSetupStep, WorkspaceSetupStepId } from "@/lib/workspace-setup-steps";

export interface WorkspaceSetupCardProps {
  steps: ReadonlyArray<WorkspaceSetupStep>;
  completedCount: number;
  totalCount: number;
  progressPercent: number;
  selectedStepId: WorkspaceSetupStepId | null;
  onSelectStep: (stepId: WorkspaceSetupStepId) => void;
  onPrimaryAction?: (step: WorkspaceSetupStep) => void;
  onSkipStep?: (step: WorkspaceSetupStep) => void;
  onUndoSkipStep?: (stepId: WorkspaceSetupStepId) => void;
  skippedStepIds?: ReadonlyArray<WorkspaceSetupStepId>;
  skipPendingStepId?: WorkspaceSetupStepId | null;
  className?: string;
}

function isStepSkipped(step: WorkspaceSetupStep, skippedStepIds?: ReadonlyArray<WorkspaceSetupStepId>): boolean {
  if (!step.completed) return false;
  if (skippedStepIds) return skippedStepIds.includes(step.id);
  return (
    (step.id === "auth" && step.subtitle === "이메일 로그인만 사용 확인됨") ||
    (step.id === "team" && step.subtitle === "혼자 사용 확인됨")
  );
}

function StepStatusIcon({ status }: { status: WorkspaceSetupStep["status"] }) {
  if (status === "completed") {
    return (
      <span aria-hidden="true" className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--pw-token-success)] text-background">
        <Check className="size-3.5 stroke-[2.5]" />
      </span>
    );
  }
  if (status === "active") {
    return (
      <span aria-hidden="true" className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border-2 border-[var(--pw-token-accent)] bg-card">
        <span className="size-1.5 rounded-full bg-[var(--pw-token-accent)]" />
      </span>
    );
  }
  return <span aria-hidden="true" className="mt-0.5 inline-flex size-5 shrink-0 rounded-full border border-border bg-card" />;
}

function StepStatusBadge({ status, skipped }: { status: WorkspaceSetupStep["status"]; skipped: boolean }) {
  if (skipped) {
    return <span className="shrink-0 rounded-full bg-[var(--pw-token-warning-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--pw-token-warning-text)]">건너뜀</span>;
  }
  if (status === "completed") {
    return <span className="shrink-0 rounded-full bg-[var(--pw-token-success-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--pw-token-success-text)]">완료</span>;
  }
  if (status === "active") {
    return <span className="shrink-0 rounded-full bg-[var(--pw-token-accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--pw-token-accent-text)]">진행 중</span>;
  }
  return <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">대기</span>;
}

export function WorkspaceSetupCard({
  steps,
  completedCount,
  totalCount,
  progressPercent,
  selectedStepId,
  onSelectStep,
  onPrimaryAction,
  onSkipStep,
  onUndoSkipStep,
  skippedStepIds,
  skipPendingStepId = null,
  className,
}: WorkspaceSetupCardProps) {
  const clampedRatio = Math.max(0, Math.min(1, progressPercent / 100));

  return (
    <section
      aria-labelledby="workspace-setup-card-title"
      className={cn("overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xs", className)}
    >
      <div className="border-b border-border px-5 py-4">
        <div className="flex items-center justify-between gap-3">
          <h2 id="workspace-setup-card-title" className="text-balance text-sm font-semibold text-foreground">
            워크스페이스 초기 설정
          </h2>
          <span className="tabular-nums text-xs font-medium text-muted-foreground">
            {completedCount} / {totalCount}
          </span>
        </div>
        <div
          role="progressbar"
          aria-label="워크스페이스 초기 설정 진행률"
          aria-valuenow={completedCount}
          aria-valuemin={0}
          aria-valuemax={totalCount}
          className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            className="h-full w-full origin-left rounded-full bg-[var(--pw-token-success)] transition-transform duration-200 ease-out"
            style={{ transform: `scaleX(${clampedRatio})` }}
          />
        </div>
      </div>

      <ol className="divide-y divide-border">
        {steps.map((step) => {
          const isSelected = step.id === selectedStepId;
          const isHighlighted = isSelected || step.status === "active";
          const canSkip = !step.completed && (step.id === "auth" || step.id === "team");
          const isSkipped = isStepSkipped(step, skippedStepIds);
          const isSkipping = skipPendingStepId === step.id;

          return (
            <li
              key={step.id}
              className={cn(
                "transition-colors duration-150",
                isSelected
                  ? "border-l-2 border-l-[var(--pw-token-accent)] bg-accent/50"
                  : "border-l-2 border-l-transparent hover:bg-accent/30",
              )}
            >
              <button
                type="button"
                onClick={() => onSelectStep(step.id)}
                aria-current={isSelected ? "step" : undefined}
                aria-label={`${step.index + 1}단계 ${step.title} 열기`}
                className="flex w-full items-start gap-3.5 px-5 py-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <StepStatusIcon status={step.status} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          "truncate text-sm",
                          step.completed ? "font-medium text-foreground" : isHighlighted ? "font-semibold text-foreground" : "font-medium text-muted-foreground",
                        )}
                      >
                        {step.title}
                      </span>
                      <StepStatusBadge status={step.status} skipped={isSkipped} />
                    </div>
                    <ChevronRight
                      aria-hidden="true"
                      className={cn("size-4 shrink-0 transition-transform duration-150", isSelected ? "translate-x-0.5 text-foreground" : "text-muted-foreground/60")}
                    />
                  </div>
                  <p className="mt-0.5 text-pretty text-xs text-muted-foreground">
                    {step.completed ? step.subtitle : isSelected ? step.description : step.subtitle}
                  </p>
                </div>
              </button>

              {isSelected && !step.completed && (
                <div className="flex flex-wrap items-center gap-2.5 pb-4 pl-12 pr-5">
                  {onPrimaryAction && (
                    <button
                      type="button"
                      onClick={() => onPrimaryAction(step)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-foreground px-3.5 text-xs font-medium text-background transition-colors duration-150 hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span>{step.ctaLabel}</span>
                      <ArrowRight aria-hidden="true" className="size-3.5" />
                    </button>
                  )}
                  {canSkip && onSkipStep ? (
                    <button
                      type="button"
                      disabled={isSkipping}
                      onClick={() => onSkipStep(step)}
                      aria-label={`${step.title} 건너뛰기`}
                      className="inline-flex h-8 items-center rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      {isSkipping ? "저장 중..." : "건너뛰기"}
                    </button>
                  ) : (
                    <span className="text-xs text-muted-foreground">우측 가이드에서 바로 진행</span>
                  )}
                </div>
              )}

              {step.completed && (
                <div className="flex flex-wrap items-center gap-2 pb-3.5 pl-12 pr-5">
                  <button
                    type="button"
                    onClick={() => onSelectStep(step.id)}
                    aria-label={`${step.title} 다시 설정하기`}
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <RotateCcw aria-hidden="true" className="size-3" />
                    <span>다시 설정하기</span>
                  </button>
                  {isSkipped && onUndoSkipStep && (
                    <button
                      type="button"
                      disabled={isSkipping}
                      onClick={() => onUndoSkipStep(step.id)}
                      aria-label={`${step.title} 건너뛰기 취소`}
                      className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      <Undo2 aria-hidden="true" className="size-3" />
                      <span>{isSkipping ? "복원 중..." : "건너뛰기 취소"}</span>
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
