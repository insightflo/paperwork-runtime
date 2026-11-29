export type TrimCodeBlocksOptions = {
  maxLinesPerBlock?: number;
  headLines?: number;
  tailLines?: number;
};

export type TrimCodeBlocksResult = {
  text: string;
  blocksScanned: number;
  blocksTrimmed: number;
  linesOmitted: number;
  charsSaved: number;
};

type FenceMarker = "`" | "~";

type FenceLine = {
  marker: FenceMarker;
  length: number;
};

const DEFAULT_MAX_LINES_PER_BLOCK = 40;
const DEFAULT_HEAD_LINES = 20;
const DEFAULT_TAIL_LINES = 10;

function parseFenceLine(line: string): FenceLine | null {
  const match = /^(`{3,}|~{3,})/.exec(line);
  if (!match) return null;

  const markerRun = match[1] ?? "";
  if (markerRun.length < 3) return null;

  return {
    marker: markerRun.startsWith("`") ? "`" : "~",
    length: markerRun.length,
  };
}

function sanitizeLineCount(
  value: number | undefined,
  fallback: number,
  minimum = 0,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(minimum, Math.floor(value)));
}

function sanitizeMaxLinesPerBlock(value: number | undefined): number {
  return sanitizeLineCount(value, DEFAULT_MAX_LINES_PER_BLOCK, 1);
}

function capHeadAndTailLines(
  headLines: number,
  tailLines: number,
  maxLinesPerBlock: number,
): { headLines: number; tailLines: number } {
  if (headLines + tailLines < maxLinesPerBlock) return { headLines, tailLines };

  const cap = Math.floor(maxLinesPerBlock / 2);
  return {
    headLines: Math.min(headLines, cap),
    tailLines: Math.min(tailLines, cap),
  };
}

function findClosingFenceIndex(
  lines: readonly string[],
  openingFence: FenceLine,
  openingIndex: number,
): number {
  for (let index = openingIndex + 1; index < lines.length; index += 1) {
    const fenceLine = parseFenceLine(lines[index] ?? "");
    if (
      fenceLine !== null &&
      fenceLine.marker === openingFence.marker &&
      fenceLine.length >= openingFence.length
    ) {
      return index;
    }
  }
  return -1;
}

function omittedLinesMarker(omittedCount: number): string {
  return omittedCount === 1
    ? "// ... (1 line omitted)"
    : `// ... (${omittedCount} lines omitted)`;
}

export function trimFencedCodeBlocks(
  markdown: string,
  options: TrimCodeBlocksOptions = {},
): TrimCodeBlocksResult {
  const normalizedMarkdown = markdown.replace(/\r\n/g, "\n");
  const maxLinesPerBlock = sanitizeMaxLinesPerBlock(options.maxLinesPerBlock);
  const uncappedHeadLines = sanitizeLineCount(options.headLines, DEFAULT_HEAD_LINES);
  const uncappedTailLines = sanitizeLineCount(options.tailLines, DEFAULT_TAIL_LINES);
  const { headLines, tailLines } = capHeadAndTailLines(
    uncappedHeadLines,
    uncappedTailLines,
    maxLinesPerBlock,
  );

  const lines = normalizedMarkdown.split("\n");
  const outputLines: string[] = [];
  let blocksScanned = 0;
  let blocksTrimmed = 0;
  let linesOmitted = 0;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const openingFence = parseFenceLine(line);

    if (openingFence === null) {
      outputLines.push(line);
      index += 1;
      continue;
    }

    blocksScanned += 1;

    const closingIndex = findClosingFenceIndex(lines, openingFence, index);
    if (closingIndex === -1) {
      outputLines.push(...lines.slice(index));
      break;
    }

    outputLines.push(line);

    const bodyLines = lines.slice(index + 1, closingIndex);
    if (bodyLines.length > maxLinesPerBlock) {
      const omittedCount = bodyLines.length - headLines - tailLines;
      outputLines.push(...bodyLines.slice(0, headLines));
      outputLines.push(omittedLinesMarker(omittedCount));
      outputLines.push(...bodyLines.slice(bodyLines.length - tailLines));
      blocksTrimmed += 1;
      linesOmitted += omittedCount;
    } else {
      outputLines.push(...bodyLines);
    }

    outputLines.push(lines[closingIndex] ?? "");
    index = closingIndex + 1;
  }

  const text = outputLines.join("\n");
  return {
    text,
    blocksScanned,
    blocksTrimmed,
    linesOmitted,
    charsSaved: Math.max(0, markdown.length - text.length),
  };
}
