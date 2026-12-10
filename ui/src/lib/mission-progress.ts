// Pure display helpers for mission workflow run step progress.
// Prefers server `resolvedSteps`/`progressPct`; falls back safely on legacy 6-field payloads.
import type { MissionWorkflowRun, MissionWorkflowRunProgress } from "../api/mission-workflow-types";

export interface ResolvedMissionProgress {
  totalSteps: number;
  completedSteps: number;
  skippedSteps: number;
  failedSteps: number;
  resolvedSteps: number;
  countedSkippedSteps: number;
  progressPct: number;
  isFullyResolved: boolean;
}

function isEligibleStatus(runStatus?: string | null): boolean {
  return runStatus == null || runStatus === "pending" || runStatus === "running" || runStatus === "completed";
}

function toNonNeg(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function resolveMissionProgress(
  progress: Partial<MissionWorkflowRunProgress> | null | undefined,
  runStatus?: MissionWorkflowRun["status"] | string | null,
): ResolvedMissionProgress {
  const totalSteps = toNonNeg(progress?.totalSteps) ?? 0;
  const completedSteps = toNonNeg(progress?.completedSteps) ?? 0;
  const skippedSteps = toNonNeg(progress?.skippedSteps) ?? 0;
  const failedSteps = toNonNeg(progress?.failedSteps) ?? 0;

  const serverResolved = toNonNeg(progress?.resolvedSteps);
  const eligible = failedSteps === 0 && isEligibleStatus(runStatus);
  const rawResolved = serverResolved ?? (eligible ? completedSteps + skippedSteps : completedSteps);
  const resolvedSteps = totalSteps > 0 ? Math.min(totalSteps, rawResolved) : rawResolved;
  const countedSkippedSteps = Math.max(0, resolvedSteps - completedSteps);

  const serverPct = toNonNeg(progress?.progressPct);
  const rawPct = serverPct ?? (totalSteps > 0 ? Math.round((resolvedSteps / totalSteps) * 100) : 0);
  const progressPct = Math.max(0, Math.min(100, Math.round(rawPct)));

  return {
    totalSteps,
    completedSteps,
    skippedSteps,
    failedSteps,
    resolvedSteps,
    countedSkippedSteps,
    progressPct,
    isFullyResolved: totalSteps > 0 && resolvedSteps === totalSteps && failedSteps === 0,
  };
}

export function formatStepProgressLabel(
  p: Pick<ResolvedMissionProgress, "totalSteps" | "completedSteps" | "resolvedSteps" | "countedSkippedSteps" | "progressPct">,
): string {
  return p.countedSkippedSteps > 0
    ? `${p.resolvedSteps}/${p.totalSteps} (건너뜀 ${p.countedSkippedSteps}) · ${p.progressPct}%`
    : `${p.completedSteps}/${p.totalSteps} · ${p.progressPct}%`;
}
