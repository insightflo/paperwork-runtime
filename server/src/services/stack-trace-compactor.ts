export type CompactStackTraceOptions = {
  maxFrames?: number;
  collapseExternalFrames?: boolean;
};

export type CompactStackTraceResult = {
  text: string;
  totalFrames: number;
  keptFrames: number;
  collapsedExternalCount: number;
  droppedFrames: number;
  charsSaved: number;
};

const DEFAULT_MAX_FRAMES = 12;
const STACK_FRAME_LINE_PATTERN = /^\s+at\s+/;

function normalizeMaxFrames(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_FRAMES;
  return Math.max(0, Math.floor(value));
}

function isExternalFrame(line: string): boolean {
  return line.includes("node_modules/") || line.includes("node:internal/") || line.includes("(internal/");
}

export function compactStackTrace(
  rawTrace: string,
  options: CompactStackTraceOptions = {},
): CompactStackTraceResult {
  const maxFrames = normalizeMaxFrames(options.maxFrames);
  const collapseExternalFrames = options.collapseExternalFrames ?? true;
  const normalizedTrace = rawTrace.replace(/\r\n/g, "\n");
  const outputLines: string[] = [];
  let totalFrames = 0;
  let keptFrames = 0;
  let collapsedExternalCount = 0;
  let droppedFrames = 0;
  let pendingExternalCount = 0;

  const flushExternalFrames = (): void => {
    if (pendingExternalCount === 0) return;
    outputLines.push(`    ... (${pendingExternalCount} external frame(s) collapsed)`);
    collapsedExternalCount += pendingExternalCount;
    pendingExternalCount = 0;
  };

  for (const line of normalizedTrace.split("\n")) {
    if (!STACK_FRAME_LINE_PATTERN.test(line)) {
      flushExternalFrames();
      outputLines.push(line);
      continue;
    }

    totalFrames += 1;
    if (keptFrames >= maxFrames) {
      droppedFrames += 1;
      continue;
    }

    if (collapseExternalFrames && isExternalFrame(line)) {
      pendingExternalCount += 1;
      continue;
    }

    flushExternalFrames();
    outputLines.push(line);
    keptFrames += 1;
  }

  flushExternalFrames();
  if (droppedFrames > 0) {
    outputLines.push(`    ... (${droppedFrames} more frame(s) omitted)`);
  }

  const text = outputLines.join("\n");
  return {
    text,
    totalFrames,
    keptFrames,
    collapsedExternalCount,
    droppedFrames,
    charsSaved: Math.max(0, rawTrace.length - text.length),
  };
}
