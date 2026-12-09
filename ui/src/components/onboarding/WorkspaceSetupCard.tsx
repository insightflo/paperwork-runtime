import { ArrowRight, Check, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import type { WorkspaceSetupStep, WorkspaceSetupStepId } from "@/lib/workspace-setup-steps";

export interface WorkspaceSetupCardProps {
  steps: ReadonlyArray<WorkspaceSetupStep>;
  completedCount: number;
  totalCount: number;
  progressPercent: number;
  selectedStepId: WorkspaceSetupStepId;
  onSelectStep: (stepId: WorkspaceSetupStepId) => void;
  onPrimaryAction?: (step: WorkspaceSetupStep) => void;
  onSkipStep?: (step: WorkspaceSetupStep) => void;
  skipPendingStepId?: WorkspaceSetupStepId | null;
  className?: string;
}

function StepStatusIcon({ status }: { status: WorkspaceSetupStep["status"] }) {
  if (status === "completed") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--pw-token-success)] text-background"
      >
        <Check className="size-3.5 stroke-[2.5]" />
      </span>
    );
  }
  if (status === "active") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border-2 border-[var(--pw-token-accent)] bg-card"
      >
        <span className="size-1.5 rounded-full bg-[var(--pw-token-accent)]" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-0.5 inline-flex size-5 shrink-0 rounded-full border border-border bg-card"
    />
  );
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
  skipPendingStepId = null,
  className,
}: WorkspaceSetupCardProps) {
  const clampedRatio = Math.max(0, Math.min(1, progressPercent / 100));

  return (
    <section
      aria-labelledby="workspace-setup-card-title"
      className={cn(
        "overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xs",
        className,
      )}
    >
      <div className="border-b border-border px-5 py-4">
        <div className="flex items-center justify-between gap-3">
          <h2
            id="workspace-setup-card-title"
            className="text-balance text-sm font-semibold text-foreground"
          >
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
                className="flex w-full items-start gap-3.5 px-5 py-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <StepStatusIcon status={step.status} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn(
                        "truncate text-sm",
                        step.completed
                          ? "font-medium text-foreground"
                          : isHighlighted
                            ? "font-semibold text-foreground"
                            : "font-medium text-muted-foreground",
                      )}
                    >
                      {step.title}
                    </span>
                    <ChevronRight
                      aria-hidden="true"
                      className={cn(
                        "size-4 shrink-0 transition-transform duration-150",
                        isSelected ? "translate-x-0.5 text-foreground" : "text-muted-foreground/60",
                      )}
                    />
                  </div>
                  <p className="mt-0.5 text-pretty text-xs text-muted-foreground">
                    {step.completed ? step.subtitle : isSelected ? step.description : step.subtitle}
                  </p>
                </div>
              </button>

              {isSelected && !step.completed && (
                <div className="flex flex-wrap items-center gap-2.5 pb-4 pl-13 pr-5">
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
                      className="inline-flex h-8 items-center rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:opacity-50"
                    >
                      {isSkipping ? "저장 중..." : "건너뛰기"}
                    </button>
                  ) : (
                    <span className="text-xs text-muted-foreground">우측 가이드에서 바로 진행</span>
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
