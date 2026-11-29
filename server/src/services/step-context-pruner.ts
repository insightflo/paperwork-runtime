export const DEFAULT_SUMMARY_MAX_CHARS = 160;

export interface CompletedStepOutput {
  stepId: string;
  status: string;
  output: string;
  oneLineSummary?: string;
}

export interface PrunedStepOutput {
  stepId: string;
  status: string;
  content: string;
  pruned: boolean;
  savedChars: number;
}

export interface StepContextPruneResult {
  steps: PrunedStepOutput[];
  prunedCount: number;
  totalSavedChars: number;
}

function normalizeSummaryMaxChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_SUMMARY_MAX_CHARS;
  return Math.max(0, Math.floor(value));
}

function collapseToSingleLine(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function firstNonEmptyLine(output: string): string {
  for (const line of output.split(/\r?\n/)) {
    const collapsed = collapseToSingleLine(line);
    if (collapsed.length > 0) return collapsed;
  }
  return "";
}

function truncateWithEllipsis(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 0) return "";
  if (maxChars <= 3) return ".".repeat(maxChars);
  return `${value.slice(0, maxChars - 3).trimEnd()}...`;
}

function compactSummary(step: CompletedStepOutput, summaryMaxChars: number): string {
  const preferred = step.oneLineSummary?.trim() ?? "";
  const summary = preferred.length > 0
    ? collapseToSingleLine(preferred)
    : firstNonEmptyLine(step.output);
  return truncateWithEllipsis(summary, summaryMaxChars);
}

export function pruneCompletedStepOutputs(
  steps: ReadonlyArray<CompletedStepOutput>,
  directDependencyStepIds: ReadonlySet<string> | string[],
  opts?: { summaryMaxChars?: number },
): StepContextPruneResult {
  const dependencies = new Set<string>();
  if (Array.isArray(directDependencyStepIds)) {
    for (const stepId of directDependencyStepIds) dependencies.add(stepId);
  } else {
    directDependencyStepIds.forEach((stepId) => dependencies.add(stepId));
  }
  const summaryMaxChars = normalizeSummaryMaxChars(opts?.summaryMaxChars);
  const prunedSteps = steps.map((step): PrunedStepOutput => {
    if (dependencies.has(step.stepId)) {
      return {
        stepId: step.stepId,
        status: step.status,
        content: step.output,
        pruned: false,
        savedChars: 0,
      };
    }

    const content = compactSummary(step, summaryMaxChars);
    return {
      stepId: step.stepId,
      status: step.status,
      content,
      pruned: true,
      savedChars: Math.max(0, step.output.length - content.length),
    };
  });

  return {
    steps: prunedSteps,
    prunedCount: prunedSteps.filter((step) => step.pruned).length,
    totalSavedChars: prunedSteps.reduce((total, step) => total + step.savedChars, 0),
  };
}
