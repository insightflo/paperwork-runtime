export interface CompactWhitespaceOptions {
  maxConsecutiveBlankLines?: number;
  trimTrailingSpaces?: boolean;
  maxLines?: number;
}

export interface CompactedPromptTextResult {
  text: string;
  originalLines: number;
  finalLines: number;
  truncatedLines: number;
  savedChars: number;
}

const DEFAULT_MAX_CONSECUTIVE_BLANK_LINES = 1;

function normalizeMaxConsecutiveBlankLines(value: number | undefined): number {
  if (value === undefined || Number.isNaN(value)) return DEFAULT_MAX_CONSECUTIVE_BLANK_LINES;
  return Math.max(0, Math.floor(value));
}

function normalizeMaxLines(value: number): number {
  if (!Number.isFinite(value)) return value;
  return Math.max(0, Math.floor(value));
}

export function compactPromptWhitespace(
  raw: string,
  options?: CompactWhitespaceOptions,
): CompactedPromptTextResult {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const sourceLines = normalized.length === 0 ? [] : normalized.split("\n");
  const originalLines = sourceLines.length;
  const trimTrailingSpaces = options?.trimTrailingSpaces !== false;
  const maxConsecutiveBlankLines = normalizeMaxConsecutiveBlankLines(options?.maxConsecutiveBlankLines);
  const compactedLines: string[] = [];
  let consecutiveBlankLines = 0;

  for (const sourceLine of sourceLines) {
    const line = trimTrailingSpaces ? sourceLine.replace(/[ \t]+$/u, "") : sourceLine;
    if (line.trim() === "") {
      consecutiveBlankLines += 1;
      if (consecutiveBlankLines > maxConsecutiveBlankLines) continue;
    } else {
      consecutiveBlankLines = 0;
    }
    compactedLines.push(line);
  }

  const totalAfterCollapse = compactedLines.length;
  let finalLineList = compactedLines;
  let truncatedLines = 0;

  if (options?.maxLines !== undefined && options.maxLines >= 0) {
    const maxLines = normalizeMaxLines(options.maxLines);
    if (totalAfterCollapse > maxLines) {
      finalLineList = compactedLines.slice(0, maxLines);
      truncatedLines = totalAfterCollapse - maxLines;
    }
  }

  const text = finalLineList.join("\n");

  return {
    text,
    originalLines,
    finalLines: finalLineList.length,
    truncatedLines,
    savedChars: Math.max(0, raw.length - text.length),
  };
}
