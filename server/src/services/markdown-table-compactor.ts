export type CompactMarkdownTableResult = {
  text: string;
  compactedRows: number;
  charsSaved: number;
};

type FenceMarker = "`" | "~";

type FenceState = {
  marker: FenceMarker;
  length: number;
};

type FenceLine = FenceState & {
  closing: boolean;
};

function parseFenceLine(line: string): FenceLine | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;

  const markerRun = match[1];
  const info = match[2] ?? "";
  const marker = markerRun[0] as FenceMarker;
  if (marker === "`" && info.includes("`")) return null;

  return {
    marker,
    length: markerRun.length,
    closing: info.trim().length === 0,
  };
}

function isEscapedPipe(line: string, pipeIndex: number): boolean {
  let backslashCount = 0;
  for (let index = pipeIndex - 1; index >= 0 && line[index] === "\\"; index -= 1) {
    backslashCount += 1;
  }
  return backslashCount % 2 === 1;
}

function splitUnescapedPipes(line: string): string[] {
  const segments: string[] = [];
  let current = "";
  let consecutiveBackslashes = 0;

  for (const char of line) {
    if (char === "\\") {
      consecutiveBackslashes += 1;
      current += char;
      continue;
    }

    if (char === "|" && consecutiveBackslashes % 2 === 0) {
      segments.push(current);
      current = "";
    } else {
      current += char;
    }
    consecutiveBackslashes = 0;
  }

  segments.push(current);
  return segments;
}

function isMarkdownTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return false;

  let pipeCount = 0;
  for (const char of trimmed) {
    if (char === "|") pipeCount += 1;
  }
  return pipeCount >= 2;
}

function compactSeparatorCell(cell: string): string {
  const alignLeft = cell.startsWith(":");
  const alignRight = cell.endsWith(":");
  return `${alignLeft ? ":" : ""}---${alignRight ? ":" : ""}`;
}

function compactTableRow(line: string): string {
  const trimmed = line.trim();
  const segments = splitUnescapedPipes(trimmed);
  const withoutLeadingDelimiter = segments.slice(1);
  const hasUnescapedClosingDelimiter = !isEscapedPipe(trimmed, trimmed.length - 1);
  const cellSegments = hasUnescapedClosingDelimiter
    ? withoutLeadingDelimiter.slice(0, -1)
    : withoutLeadingDelimiter;
  const cells = cellSegments.map((cell) => cell.trim());

  if (cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell))) {
    return `|${cells.map(compactSeparatorCell).join("|")}|`;
  }

  return `| ${cells.join(" | ")} |`;
}

export function compactMarkdownTables(markdown: string): CompactMarkdownTableResult {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const compactedLines: string[] = [];
  let compactedRows = 0;
  let activeFence: FenceState | null = null;

  for (const line of lines) {
    const fenceLine = parseFenceLine(line);

    if (activeFence) {
      compactedLines.push(line);
      if (
        fenceLine &&
        fenceLine.closing &&
        fenceLine.marker === activeFence.marker &&
        fenceLine.length >= activeFence.length
      ) {
        activeFence = null;
      }
      continue;
    }

    if (fenceLine) {
      activeFence = { marker: fenceLine.marker, length: fenceLine.length };
      compactedLines.push(line);
      continue;
    }

    if (!isMarkdownTableRow(line)) {
      compactedLines.push(line);
      continue;
    }

    const compacted = compactTableRow(line);
    if (compacted !== line) compactedRows += 1;
    compactedLines.push(compacted);
  }

  const text = compactedLines.join("\n");
  return {
    text,
    compactedRows,
    charsSaved: Math.max(0, markdown.length - text.length),
  };
}
