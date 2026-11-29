const TRUNCATION_SUFFIX = "...[truncated]";

export type FooterCompactionOptions = {
  maxFooterChars?: number;
  stripDuplicateBlankLines?: boolean;
  collapseRepeatedLines?: boolean;
};

export type FooterCompactionResult = {
  text: string;
  compacted: boolean;
  charsSaved: number;
  duplicateLinesRemoved: number;
  truncated: boolean;
};

function normalizeMaxFooterChars(value: number | undefined): number | null {
  if (value === undefined) return null;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function isBlankLine(line: string): boolean {
  return line.trim().length === 0;
}

function stripDuplicateBlankLines(lines: string[]): string[] {
  const result: string[] = [];
  let inBlankRun = false;

  for (const line of lines) {
    if (!isBlankLine(line)) {
      result.push(line);
      inBlankRun = false;
      continue;
    }

    if (!inBlankRun) result.push(line);
    inBlankRun = true;
  }

  return result;
}

function collapseRepeatedLines(lines: string[]): { lines: string[]; duplicateLinesRemoved: number } {
  const result: string[] = [];
  let previousNonEmptyTrimmed: string | null = null;
  let duplicateLinesRemoved = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      result.push(line);
      previousNonEmptyTrimmed = null;
      continue;
    }

    if (previousNonEmptyTrimmed === trimmed) {
      duplicateLinesRemoved += 1;
      continue;
    }

    result.push(line);
    previousNonEmptyTrimmed = trimmed;
  }

  return { lines: result, duplicateLinesRemoved };
}

function truncateFooter(text: string, maxFooterChars: number): string {
  if (maxFooterChars < TRUNCATION_SUFFIX.length) return text.slice(0, maxFooterChars);
  return `${text.slice(0, maxFooterChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

export function compactPromptFooter(
  footer: string,
  options: FooterCompactionOptions = {},
): FooterCompactionResult {
  const normalizedFooter = footer.replace(/\r\n/g, "\n");
  const hasTrailingNewline = normalizedFooter.endsWith("\n");
  let lines = normalizedFooter.split("\n");
  if (hasTrailingNewline) lines.pop();

  if (options.stripDuplicateBlankLines ?? true) {
    lines = stripDuplicateBlankLines(lines);
  }

  let duplicateLinesRemoved = 0;
  if (options.collapseRepeatedLines ?? true) {
    const collapsed = collapseRepeatedLines(lines);
    lines = collapsed.lines;
    duplicateLinesRemoved = collapsed.duplicateLinesRemoved;
  }

  let text = lines.join("\n");
  if (hasTrailingNewline) text += "\n";
  let truncated = false;
  const maxFooterChars = normalizeMaxFooterChars(options.maxFooterChars);
  if (maxFooterChars !== null && text.length > maxFooterChars) {
    text = truncateFooter(text, maxFooterChars);
    truncated = true;
  }

  return {
    text,
    compacted: text !== footer,
    charsSaved: Math.max(0, footer.length - text.length),
    duplicateLinesRemoved,
    truncated,
  };
}
