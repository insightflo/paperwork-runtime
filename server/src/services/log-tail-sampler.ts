export const DEFAULT_MAX_LOG_LINES = 80;
export const DEFAULT_TAIL_LINES = 30;

export interface LogTailSampleResult {
  text: string;
  keptLines: number;
  omittedLines: number;
  signalLinesPreserved: number;
}

const SIGNAL_LINE_RE = /error|fail|exception|panic|fatal|assert|timed out|enoent/i;

function normalizeLineCount(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function countSignalLines(lines: string[]): number {
  return lines.reduce((count, line) => count + (SIGNAL_LINE_RE.test(line) ? 1 : 0), 0);
}

function formatOmittedLinesMarker(omittedLines: number): string {
  if (omittedLines === 1) return "... [1 line omitted] ...";
  return `... [${omittedLines} lines omitted] ...`;
}

export function sampleLogTailForPrompt(
  rawLog: string,
  opts?: { maxLines?: number; tailLines?: number },
): LogTailSampleResult {
  const maxLines = normalizeLineCount(opts?.maxLines, DEFAULT_MAX_LOG_LINES);
  const tailLines = Math.min(normalizeLineCount(opts?.tailLines, DEFAULT_TAIL_LINES), maxLines);
  const lines = rawLog.split(/\r?\n/);

  if (lines.length <= maxLines) {
    return {
      text: lines.join("\n"),
      keptLines: lines.length,
      omittedLines: 0,
      signalLinesPreserved: countSignalLines(lines),
    };
  }

  const tailStart = Math.max(0, lines.length - tailLines);
  const tail = lines.slice(tailStart);
  const signalBudget = Math.max(0, maxLines - tailLines);
  const signalIndexes = new Set<number>();

  for (let index = 0; index < tailStart && signalIndexes.size < signalBudget; index += 1) {
    if (SIGNAL_LINE_RE.test(lines[index])) signalIndexes.add(index);
  }

  const prefixSignalLines = Array.from(signalIndexes)
    .sort((left, right) => left - right)
    .map((index) => lines[index]);
  const keptLines = prefixSignalLines.length + tail.length;
  const omittedLines = lines.length - keptLines;
  const sampledLines = [
    ...prefixSignalLines,
    formatOmittedLinesMarker(omittedLines),
    ...tail,
  ];

  return {
    text: sampledLines.join("\n"),
    keptLines,
    omittedLines,
    signalLinesPreserved: countSignalLines([...prefixSignalLines, ...tail]),
  };
}
