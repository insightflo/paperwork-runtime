export const DEFAULT_CONTEXT_LINES = 4;
export const DEFAULT_MAX_SNIPPET_CHARS = 3000;

export interface ArtifactSnippetResult {
  snippet: string;
  includedRanges: Array<{ startLine: number; endLine: number }>;
  totalLines: number;
  truncated: boolean;
}

type LineRange = { startLine: number; endLine: number };
type RenderedRange = { range: LineRange; text: string };

const RANGE_SEPARATOR = "\n---\n";
const TRUNCATION_MARKER = "\n...[truncated]";

function normalizeNonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function mergeRanges(ranges: LineRange[]): LineRange[] {
  const sorted = ranges
    .map((range) => ({ ...range }))
    .sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine);
  const merged: LineRange[] = [];

  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, range.endLine);
    } else {
      merged.push(range);
    }
  }

  return merged;
}

function renderRange(lines: string[], range: LineRange): string {
  const renderedLines: string[] = [];
  for (let lineNumber = range.startLine; lineNumber <= range.endLine; lineNumber += 1) {
    renderedLines.push(`L${lineNumber}: ${lines[lineNumber - 1]}`);
  }
  return renderedLines.join("\n");
}

function clampRenderedRanges(renderedRanges: RenderedRange[], charLimit: number): LineRange[] {
  const clamped: LineRange[] = [];
  let rangeStart = 0;

  for (const renderedRange of renderedRanges) {
    if (charLimit <= rangeStart) break;
    const rangeEnd = rangeStart + renderedRange.text.length;
    const visibleChars = Math.min(renderedRange.text.length, charLimit - rangeStart);
    const renderedLines = renderedRange.text.split("\n");
    let cursor = 0;
    let endLine = renderedRange.range.startLine - 1;

    for (let index = 0; index < renderedLines.length; index += 1) {
      if (visibleChars <= cursor) break;
      endLine = renderedRange.range.startLine + index;
      cursor += renderedLines[index].length + 1;
    }

    if (endLine >= renderedRange.range.startLine) {
      clamped.push({ startLine: renderedRange.range.startLine, endLine });
    }
    if (charLimit < rangeEnd) break;
    rangeStart = rangeEnd + RANGE_SEPARATOR.length;
  }

  return clamped;
}

export function extractFocusedArtifactSnippet(
  content: string,
  focusLines: number[],
  opts?: { contextLines?: number; maxChars?: number },
): ArtifactSnippetResult {
  const lines = content === "" ? [] : content.split("\n");
  const totalLines = lines.length;
  const contextLines = normalizeNonNegativeInteger(opts?.contextLines, DEFAULT_CONTEXT_LINES);
  const maxChars = normalizeNonNegativeInteger(opts?.maxChars, DEFAULT_MAX_SNIPPET_CHARS);
  const validFocusLines = focusLines.filter(
    (focusLine) => Number.isInteger(focusLine) && focusLine >= 1 && focusLine <= totalLines,
  );

  const expandedRanges: LineRange[] = [];
  if (validFocusLines.length === 0) {
    if (totalLines > 0) {
      expandedRanges.push({ startLine: 1, endLine: Math.min(totalLines, 20) });
    }
  } else {
    for (const focusLine of validFocusLines) {
      expandedRanges.push({
        startLine: Math.max(1, focusLine - contextLines),
        endLine: Math.min(totalLines, focusLine + contextLines),
      });
    }
  }

  const includedRanges = mergeRanges(expandedRanges);
  const renderedRanges = includedRanges.map((range) => ({ range, text: renderRange(lines, range) }));
  const rendered = renderedRanges.map((renderedRange) => renderedRange.text).join(RANGE_SEPARATOR);
  const truncated = rendered.length > maxChars;

  if (!truncated) {
    return {
      snippet: rendered,
      includedRanges,
      totalLines,
      truncated,
    };
  }

  const markerFits = maxChars >= TRUNCATION_MARKER.length;
  const contentCharLimit = markerFits ? maxChars - TRUNCATION_MARKER.length : maxChars;
  const truncatedContent = rendered.slice(0, contentCharLimit);

  return {
    snippet: markerFits ? `${truncatedContent}${TRUNCATION_MARKER}` : truncatedContent,
    includedRanges: clampRenderedRanges(renderedRanges, contentCharLimit),
    totalLines,
    truncated,
  };
}
