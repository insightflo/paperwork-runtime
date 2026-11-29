export interface CompletedStepDigestInput {
  stepId: string;
  status: "succeeded" | "failed" | "skipped";
  outputText: string;
  artifactPaths?: readonly string[];
}

export interface DistillOptions {
  maxCharsPerStep?: number;
  maxTotalChars?: number;
  includeSkipped?: boolean;
}

export interface DistilledStepSummary {
  markdown: string;
  includedStepIds: string[];
  omittedStepIds: string[];
  totalChars: number;
}

const DEFAULT_MAX_CHARS_PER_STEP = 160;
const MIN_MAX_CHARS_PER_STEP = 10;
const DEFAULT_MAX_TOTAL_CHARS = 4000;
const MIN_MAX_TOTAL_CHARS = 0;

interface NormalizedDistillOptions {
  maxCharsPerStep: number;
  maxTotalChars: number;
  includeSkipped: boolean;
}

interface IndexedStepLine {
  index: number;
  stepId: string;
  status: CompletedStepDigestInput["status"];
  line: string;
}

function normalizeLimit(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function normalizeOptions(options: DistillOptions): NormalizedDistillOptions {
  return {
    maxCharsPerStep: normalizeLimit(
      options.maxCharsPerStep,
      DEFAULT_MAX_CHARS_PER_STEP,
      MIN_MAX_CHARS_PER_STEP,
    ),
    maxTotalChars: normalizeLimit(
      options.maxTotalChars,
      DEFAULT_MAX_TOTAL_CHARS,
      MIN_MAX_TOTAL_CHARS,
    ),
    includeSkipped: options.includeSkipped === true,
  };
}

function compactOutput(outputText: string, maxCharsPerStep: number): string {
  const compacted = outputText.replace(/\s+/g, " ").trim();
  if (compacted.length <= maxCharsPerStep) return compacted;
  return `${compacted.slice(0, maxCharsPerStep - 3)}...`;
}

function formatStepLine(step: CompletedStepDigestInput, maxCharsPerStep: number): string {
  const artifactsSuffix = step.artifactPaths !== undefined && step.artifactPaths.length > 0
    ? ` [artifacts: ${step.artifactPaths.join(", ")}]`
    : "";
  return `- [${step.stepId}] (${step.status}) ${compactOutput(step.outputText, maxCharsPerStep)}${artifactsSuffix}`;
}

function statusPriority(status: CompletedStepDigestInput["status"]): number {
  switch (status) {
    case "failed":
      return 0;
    case "succeeded":
      return 1;
    case "skipped":
      return 2;
  }
}

export function distillCompletedStepSummaries(
  steps: readonly CompletedStepDigestInput[],
  options: DistillOptions = {},
): DistilledStepSummary {
  const limits = normalizeOptions(options);
  const candidates: IndexedStepLine[] = [];

  steps.forEach((step, index) => {
    if (step.status === "skipped" && !limits.includeSkipped) return;
    candidates.push({
      index,
      stepId: step.stepId,
      status: step.status,
      line: formatStepLine(step, limits.maxCharsPerStep),
    });
  });

  const prioritized = [...candidates].sort((left, right) => {
    const priorityDelta = statusPriority(left.status) - statusPriority(right.status);
    return priorityDelta !== 0 ? priorityDelta : left.index - right.index;
  });

  const includedIndexes = new Set<number>();
  let accumulatedChars = 0;
  let includedCount = 0;

  for (const candidate of prioritized) {
    const separatorChars = includedCount > 0 ? 1 : 0;
    const nextChars = accumulatedChars + separatorChars + candidate.line.length;
    if (nextChars > limits.maxTotalChars) continue;
    includedIndexes.add(candidate.index);
    accumulatedChars = nextChars;
    includedCount += 1;
  }

  const included = candidates.filter((candidate) => includedIndexes.has(candidate.index));
  const markdown = included.map((candidate) => candidate.line).join("\n");
  const includedStepIds = included.map((candidate) => candidate.stepId);
  const omittedStepIds = steps.flatMap((step, index) => (
    includedIndexes.has(index) ? [] : [step.stepId]
  ));

  return {
    markdown,
    includedStepIds,
    omittedStepIds,
    totalChars: markdown.length,
  };
}
