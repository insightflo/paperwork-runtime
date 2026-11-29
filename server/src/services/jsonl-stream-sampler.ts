export type SampleJsonlOptions = {
  maxLines?: number;
  headLines?: number;
  tailLines?: number;
  prioritizeErrorLines?: boolean;
};

export type SampleJsonlResult = {
  text: string;
  totalLines: number;
  keptLines: number;
  omittedLines: number;
  errorLinesPrioritized: number;
  truncated: boolean;
  charsSaved: number;
};

const DEFAULT_MAX_LINES = 40;
const DEFAULT_HEAD_LINES = 10;
const DEFAULT_TAIL_LINES = 10;
const ERROR_LINE_FALLBACK_PATTERN = /(?:error|fatal)/i;

function normalizeNonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  if (value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrioritizedLevel(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.toLowerCase();
  return normalized === "error" || normalized === "fatal" || normalized === "warn";
}

function isPrioritizedErrorLine(line: string): boolean {
  let parsed: unknown;

  try {
    parsed = JSON.parse(line);
  } catch {
    return ERROR_LINE_FALLBACK_PATTERN.test(line);
  }

  if (isJsonObject(parsed)) {
    if (
      isPrioritizedLevel(parsed.level) ||
      isPrioritizedLevel(parsed.severity) ||
      Boolean(parsed.error)
    ) {
      return true;
    }

    if ("level" in parsed || "severity" in parsed || "error" in parsed) {
      return false;
    }
  }

  return ERROR_LINE_FALLBACK_PATTERN.test(line);
}

export function sampleJsonlStream(
  rawJsonl: string,
  options?: SampleJsonlOptions,
): SampleJsonlResult {
  const maxLines = normalizeNonNegativeInteger(options?.maxLines, DEFAULT_MAX_LINES);
  const headLines = normalizeNonNegativeInteger(options?.headLines, DEFAULT_HEAD_LINES);
  const tailLines = normalizeNonNegativeInteger(options?.tailLines, DEFAULT_TAIL_LINES);
  const prioritizeErrorLines = options?.prioritizeErrorLines ?? true;
  const normalizedJsonl = rawJsonl.replace(/\r\n/g, "\n");
  const lines = normalizedJsonl.split("\n").filter((line) => line.length > 0);
  const totalLines = lines.length;

  if (totalLines <= maxLines) {
    const text = lines.join("\n");
    return {
      text,
      totalLines,
      keptLines: totalLines,
      omittedLines: 0,
      errorLinesPrioritized: 0,
      truncated: false,
      charsSaved: Math.max(0, rawJsonl.length - text.length),
    };
  }

  const selectedIndexes = new Set<number>();
  const head = Math.min(headLines, maxLines);

  for (let index = 0; index < head; index += 1) {
    selectedIndexes.add(index);
  }

  const tail = Math.min(tailLines, Math.max(0, maxLines - head));
  const firstTailIndex = totalLines - tail;

  for (let index = firstTailIndex; index < totalLines; index += 1) {
    selectedIndexes.add(index);
  }

  let errorLinesPrioritized = 0;
  const remainingCapacity = maxLines - selectedIndexes.size;

  if (prioritizeErrorLines && remainingCapacity > 0) {
    for (
      let index = head;
      index < firstTailIndex && errorLinesPrioritized < remainingCapacity;
      index += 1
    ) {
      if (selectedIndexes.has(index)) continue;
      const line = lines[index];
      if (line === undefined || !isPrioritizedErrorLine(line)) continue;
      selectedIndexes.add(index);
      errorLinesPrioritized += 1;
    }
  }

  const orderedIndexes = Array.from(selectedIndexes).sort((left, right) => left - right);
  const outputLines: string[] = [];
  let previousIndex: number | undefined;

  for (const index of orderedIndexes) {
    if (previousIndex !== undefined && index > previousIndex + 1) {
      outputLines.push(`{"_omitted":${index - previousIndex - 1}}`);
    }

    const line = lines[index];
    if (line !== undefined) {
      outputLines.push(line);
    }
    previousIndex = index;
  }

  const text = outputLines.join("\n");
  const keptLines = orderedIndexes.length;
  const omittedLines = totalLines - keptLines;

  return {
    text,
    totalLines,
    keptLines,
    omittedLines,
    errorLinesPrioritized,
    truncated: omittedLines > 0,
    charsSaved: Math.max(0, rawJsonl.length - text.length),
  };
}
