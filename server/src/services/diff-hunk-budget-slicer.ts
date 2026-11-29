export type DiffHunkBudgetOptions = {
  maxChars?: number;
  maxHunksPerFile?: number;
};

export type DiffHunkBudgetResult = {
  diff: string;
  totalHunks: number;
  keptHunks: number;
  omittedHunks: number;
  truncated: boolean;
  charsSaved: number;
};

type ParsedDiffSection = {
  headerLines: string[];
  hunks: string[][];
};

type OutputState = {
  lines: string[];
  textChars: number;
};

const DEFAULT_MAX_CHARS = 16_000;

function sanitizeMaxChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_CHARS;
  return Math.max(0, Math.floor(value));
}

function sanitizeMaxHunksPerFile(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return undefined;
  return value;
}

function splitLogicalLines(input: string): string[] {
  if (input.length === 0) return [];
  const lines = input.split("\n");
  if (input.endsWith("\n")) lines.pop();
  return lines;
}

function splitIntoFileSections(lines: readonly string[]): string[][] {
  const sections: string[][] = [];
  let currentSection: string[] = [];

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (currentSection.length > 0) sections.push(currentSection);
      currentSection = [line];
    } else {
      currentSection.push(line);
    }
  }

  if (currentSection.length > 0) sections.push(currentSection);
  return sections;
}

function parseFileSection(sectionLines: readonly string[]): ParsedDiffSection {
  const firstHunkIndex = sectionLines.findIndex((line) => line.startsWith("@@ "));
  if (firstHunkIndex === -1) {
    return { headerLines: [...sectionLines], hunks: [] };
  }

  const hunks: string[][] = [];
  let currentHunk: string[] | undefined;

  for (let index = firstHunkIndex; index < sectionLines.length; index += 1) {
    const line = sectionLines[index];
    if (line.startsWith("@@ ")) {
      currentHunk = [line];
      hunks.push(currentHunk);
    } else if (currentHunk !== undefined) {
      currentHunk.push(line);
    }
  }

  return {
    headerLines: sectionLines.slice(0, firstHunkIndex),
    hunks,
  };
}

function measureTextChars(lines: readonly string[]): number {
  let textChars = 0;
  for (const line of lines) textChars += line.length;
  return textChars;
}

function outputLength(textChars: number, lineCount: number, endsWithNewline: boolean): number {
  if (lineCount === 0) return 0;
  return textChars + lineCount - 1 + (endsWithNewline ? 1 : 0);
}

function canAppendBlock(
  state: OutputState,
  blockLines: readonly string[],
  blockTextChars: number,
  maxChars: number,
  endsWithNewline: boolean,
): boolean {
  if (blockLines.length === 0) return true;
  return outputLength(
    state.textChars + blockTextChars,
    state.lines.length + blockLines.length,
    endsWithNewline,
  ) <= maxChars;
}

function appendBlock(state: OutputState, blockLines: readonly string[], blockTextChars: number): void {
  state.lines.push(...blockLines);
  state.textChars += blockTextChars;
}

export function sliceUnifiedDiffByBudget(
  rawDiff: string,
  options: DiffHunkBudgetOptions = {},
): DiffHunkBudgetResult {
  const normalizedDiff = rawDiff.replace(/\r\n/g, "\n");
  const endsWithNewline = normalizedDiff.endsWith("\n");
  const maxChars = sanitizeMaxChars(options.maxChars);
  const maxHunksPerFile = sanitizeMaxHunksPerFile(options.maxHunksPerFile);
  const logicalLines = splitLogicalLines(normalizedDiff);
  const sections = splitIntoFileSections(logicalLines).map(parseFileSection);
  const output: OutputState = { lines: [], textChars: 0 };

  let totalHunks = 0;
  let keptHunks = 0;
  let omittedHunks = 0;
  let truncated = false;

  for (const section of sections) {
    totalHunks += section.hunks.length;

    const headerTextChars = measureTextChars(section.headerLines);
    if (!canAppendBlock(output, section.headerLines, headerTextChars, maxChars, endsWithNewline)) {
      omittedHunks += section.hunks.length;
      if (section.headerLines.length > 0 || section.hunks.length > 0) truncated = true;
      continue;
    }

    appendBlock(output, section.headerLines, headerTextChars);

    const hunkSlots = maxHunksPerFile === undefined
      ? section.hunks.length
      : Math.min(maxHunksPerFile, section.hunks.length);
    let nextHunkIndex = 0;

    while (nextHunkIndex < hunkSlots) {
      const hunk = section.hunks[nextHunkIndex];
      const hunkTextChars = measureTextChars(hunk);
      if (!canAppendBlock(output, hunk, hunkTextChars, maxChars, endsWithNewline)) break;

      appendBlock(output, hunk, hunkTextChars);
      keptHunks += 1;
      nextHunkIndex += 1;
    }

    const omittedInFile = section.hunks.length - nextHunkIndex;
    if (omittedInFile > 0) {
      omittedHunks += omittedInFile;
      truncated = true;

      const markerLines = [`... (${omittedInFile} hunk(s) omitted)`];
      const markerTextChars = measureTextChars(markerLines);
      if (canAppendBlock(output, markerLines, markerTextChars, maxChars, endsWithNewline)) {
        appendBlock(output, markerLines, markerTextChars);
      }
    }
  }

  const diff = output.lines.length === 0
    ? ""
    : `${output.lines.join("\n")}${endsWithNewline ? "\n" : ""}`;

  return {
    diff,
    totalHunks,
    keptHunks,
    omittedHunks,
    truncated,
    charsSaved: Math.max(0, rawDiff.length - diff.length),
  };
}
