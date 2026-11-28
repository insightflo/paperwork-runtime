export const DEFAULT_CONTEXT_LINES = 4;
export const DEFAULT_MAX_SNIPPET_CHARS = 3000;

export interface ArtifactSnippetResult {
  snippet: string;
  includedRanges: Array<{ startLine: number; endLine: number }>;
  totalLines: number;
  truncated: boolean;
}

type LineRange = { startLine: number; endLine: number };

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
  const rendered = includedRanges
    .map((range) => {
      const renderedLines: string[] = [];
      for (let lineNumber = range.startLine; lineNumber <= range.endLine; lineNumber += 1) {
        renderedLines.push(`L${lineNumber}: ${lines[lineNumber - 1]}`);
      }
      return renderedLines.join("\n");
    })
    .join("\n---\n");
  const truncated = rendered.length > maxChars;

  return {
    snippet: truncated ? rendered.slice(0, maxChars) : rendered,
    includedRanges,
    totalLines,
    truncated,
  };
}
