export interface PatchCompressionOptions {
  maxContextLines?: number;
  maxHunkChars?: number;
  dropBinaryFiles?: boolean;
}

export interface CompressedPatchResult {
  patch: string;
  originalChars: number;
  compressedChars: number;
  savedChars: number;
  droppedBinarySections: number;
  truncatedHunks: number;
}

const DIFF_GIT_HEADER_PATTERN = /^diff --git /;
const HUNK_HEADER_PATTERN = /^@@\s.*@@/;
const CONTEXT_COLLAPSED_MARKER = " ...";
const HUNK_TRUNCATED_MARKER = "... [hunk truncated]";

function splitPatchSections(normalizedPatch: string): string[][] {
  const sections: string[][] = [];
  let currentSection: string[] = [];

  for (const line of normalizedPatch.split("\n")) {
    if (DIFF_GIT_HEADER_PATTERN.test(line)) {
      if (currentSection.length > 0) {
        sections.push(currentSection);
      }
      currentSection = [line];
      continue;
    }
    currentSection.push(line);
  }

  if (currentSection.length > 0 || sections.length === 0) {
    sections.push(currentSection);
  }
  return sections;
}

function isBinarySection(lines: string[]): boolean {
  return lines.some((line) => line.startsWith("Binary files ") || line.startsWith("GIT binary patch"));
}

function normalizeContextLineLimit(maxContextLines: number | undefined): number {
  if (maxContextLines === undefined || !Number.isFinite(maxContextLines)) {
    return 2;
  }
  return Math.max(0, Math.floor(maxContextLines));
}

function collapseContextRuns(lines: string[], maxContextLines: number): string[] {
  const collapsed: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.startsWith(" ")) {
      collapsed.push(line);
      index += 1;
      continue;
    }

    let runEnd = index;
    while (runEnd < lines.length && lines[runEnd].startsWith(" ")) {
      runEnd += 1;
    }

    const run = lines.slice(index, runEnd);
    if (run.length > maxContextLines * 2) {
      collapsed.push(
        ...run.slice(0, maxContextLines),
        CONTEXT_COLLAPSED_MARKER,
        ...run.slice(run.length - maxContextLines),
      );
    } else {
      collapsed.push(...run);
    }
    index = runEnd;
  }

  return collapsed;
}

interface CompressedSection {
  lines: string[];
  truncatedHunks: number;
}

function compressSectionLines(
  lines: string[],
  maxContextLines: number,
  maxHunkChars: number | undefined,
): CompressedSection {
  const sourceLines = collapseContextRuns(lines, maxContextLines);
  const compressed: string[] = [];
  let truncatedHunks = 0;
  let index = 0;

  while (index < sourceLines.length && !HUNK_HEADER_PATTERN.test(sourceLines[index])) {
    compressed.push(sourceLines[index]);
    index += 1;
  }

  while (index < sourceLines.length) {
    compressed.push(sourceLines[index]);
    index += 1;

    const bodyLines: string[] = [];
    while (index < sourceLines.length && !HUNK_HEADER_PATTERN.test(sourceLines[index])) {
      bodyLines.push(sourceLines[index]);
      index += 1;
    }

    const body = bodyLines.join("\n");
    let outputBody = body;
    if (maxHunkChars !== undefined && maxHunkChars > 0 && body.length > maxHunkChars) {
      outputBody = `${body.slice(0, maxHunkChars)}\n${HUNK_TRUNCATED_MARKER}`;
      truncatedHunks += 1;
    }
    if (outputBody.length > 0) {
      compressed.push(...outputBody.split("\n"));
    }
  }

  return { lines: compressed, truncatedHunks };
}

export function compressUnifiedPatch(
  rawPatch: string,
  options: PatchCompressionOptions = {},
): CompressedPatchResult {
  const normalizedPatch = rawPatch.replace(/\r\n/g, "\n");
  const maxContextLines = normalizeContextLineLimit(options.maxContextLines);
  const compressedSections: string[] = [];
  let droppedBinarySections = 0;
  let truncatedHunks = 0;

  for (const section of splitPatchSections(normalizedPatch)) {
    if (options.dropBinaryFiles !== false && isBinarySection(section)) {
      droppedBinarySections += 1;
      continue;
    }

    const compressedSection = compressSectionLines(section, maxContextLines, options.maxHunkChars);
    truncatedHunks += compressedSection.truncatedHunks;
    compressedSections.push(compressedSection.lines.join("\n"));
  }

  const patch = compressedSections.join("\n");
  const originalChars = rawPatch.length;
  const compressedChars = patch.length;

  return {
    patch,
    originalChars,
    compressedChars,
    savedChars: Math.max(0, originalChars - compressedChars),
    droppedBinarySections,
    truncatedHunks,
  };
}
