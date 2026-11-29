export type ExtractBuildErrorsOptions = {
  contextAfterError?: number;
  maxLines?: number;
};

export type ExtractBuildErrorsResult = {
  text: string;
  errorLineCount: number;
  warningLineCount: number;
  droppedInfoLines: number;
  truncated: boolean;
  charsSaved: number;
};

const DEFAULT_CONTEXT_AFTER_ERROR = 2;
const DEFAULT_MAX_LINES = 100;
const FALLBACK_TAIL_LINES = 20;

const ERROR_LINE_PATTERN = /(?:\berror\s*(?:\[E\d+\]|TS\d+|:)|\bFATAL\b|\bSyntaxError\b|\bTypeError\b|\bReferenceError\b|\bERR_PNPM_)/i;
const WARNING_LINE_PATTERN = /(?:\bwarning\s*(?:\[|:)|\bWARN\b)/i;

function normalizeContextAfterError(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CONTEXT_AFTER_ERROR;
  return Math.max(0, Math.floor(value));
}

function normalizeMaxLines(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_LINES;
  return Math.max(1, Math.floor(value));
}

function isNonEmptyLine(line: string): boolean {
  return line.trim().length > 0;
}

export function extractBuildLogErrors(
  rawLog: string,
  options?: ExtractBuildErrorsOptions,
): ExtractBuildErrorsResult {
  const contextAfterError = normalizeContextAfterError(options?.contextAfterError);
  const maxLines = normalizeMaxLines(options?.maxLines);
  const normalizedLog = rawLog.replace(/\r\n/g, "\n");
  const lines = normalizedLog.length === 0 ? [] : normalizedLog.split("\n");
  const nonEmptyLines = lines.map(isNonEmptyLine);
  const errorIndexes: number[] = [];
  let warningLineCount = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (ERROR_LINE_PATTERN.test(line)) {
      errorIndexes.push(index);
    } else if (WARNING_LINE_PATTERN.test(line)) {
      warningLineCount += 1;
    }
  }

  const selectedIndexes = new Set<number>();

  if (errorIndexes.length > 0) {
    for (const errorIndex of errorIndexes) {
      selectedIndexes.add(errorIndex);
      let remainingContextLines = contextAfterError;

      for (
        let index = errorIndex + 1;
        index < lines.length && remainingContextLines > 0;
        index += 1
      ) {
        if (!nonEmptyLines[index]) continue;
        selectedIndexes.add(index);
        remainingContextLines -= 1;
      }
    }
  } else {
    const nonEmptyIndexes = lines
      .map((_line, index) => index)
      .filter((index) => nonEmptyLines[index]);
    const fallbackLineCount = Math.min(FALLBACK_TAIL_LINES, maxLines);

    for (const index of nonEmptyIndexes.slice(-fallbackLineCount)) {
      selectedIndexes.add(index);
    }
  }

  const orderedIndexes = Array.from(selectedIndexes).sort((left, right) => left - right);
  const extractedLines = orderedIndexes.map((index) => lines[index]);
  let droppedInfoLines = 0;

  for (let index = 0; index < lines.length; index += 1) {
    if (nonEmptyLines[index] && !selectedIndexes.has(index)) {
      droppedInfoLines += 1;
    }
  }

  const truncated = extractedLines.length > maxLines;
  const outputLines = truncated ? extractedLines.slice(0, maxLines) : extractedLines;

  if (truncated) {
    outputLines.push(`... (${extractedLines.length - maxLines} more lines omitted)`);
  }

  const text = outputLines.join("\n");

  return {
    text,
    errorLineCount: errorIndexes.length,
    warningLineCount,
    droppedInfoLines,
    truncated,
    charsSaved: Math.max(0, rawLog.length - text.length),
  };
}
