export type ExtractTestFailuresOptions = {
  maxLines?: number;
};

export type ExtractTestFailuresResult = {
  text: string;
  passedLinesDropped: number;
  keptLines: number;
  truncated: boolean;
  charsSaved: number;
};

const DEFAULT_MAX_LINES = 120;
const PASSING_TEST_LINE_PATTERN = /^\s*(?:✓|✔|PASS\b|ok\b|test\s+\S+\s+\.\.\.\s+ok\b)/;

function normalizeMaxLines(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_LINES;
  }
  return Math.max(1, Math.floor(value));
}

export function extractTestFailureSummary(
  rawOutput: string,
  options?: ExtractTestFailuresOptions,
): ExtractTestFailuresResult {
  const maxLines = normalizeMaxLines(options?.maxLines);
  const normalizedOutput = rawOutput.replace(/\r\n/g, "\n");

  if (normalizedOutput.length === 0) {
    return {
      text: "",
      passedLinesDropped: 0,
      keptLines: 0,
      truncated: false,
      charsSaved: 0,
    };
  }

  const filteredLines: string[] = [];
  let passedLinesDropped = 0;
  let previousLineWasDropped = false;

  for (const line of normalizedOutput.split("\n")) {
    const isPassingLine = PASSING_TEST_LINE_PATTERN.test(line);
    const isBlankAfterDroppedPassingLine = previousLineWasDropped && line.trim().length === 0;

    if (isPassingLine || isBlankAfterDroppedPassingLine) {
      passedLinesDropped += 1;
      previousLineWasDropped = true;
      continue;
    }

    filteredLines.push(line);
    previousLineWasDropped = false;
  }

  const truncated = filteredLines.length > maxLines;
  const keptLines = truncated ? filteredLines.slice(0, maxLines) : filteredLines;
  const omittedLineCount = filteredLines.length - keptLines.length;
  const outputLines: string[] = [];

  if (passedLinesDropped > 0) {
    outputLines.push(`[... ${passedLinesDropped} passing test line(s) omitted]`);
  }
  outputLines.push(...keptLines);
  if (truncated) {
    outputLines.push(`... (${omittedLineCount} more lines omitted)`);
  }

  const text = outputLines.join("\n");

  return {
    text,
    passedLinesDropped,
    keptLines: keptLines.length,
    truncated,
    charsSaved: Math.max(0, rawOutput.length - text.length),
  };
}
