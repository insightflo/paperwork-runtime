export type FilterGeneratedDiffOptions = {
  extraIgnoredBasenames?: readonly string[];
  extraIgnoredSuffixes?: readonly string[];
};

export type FilterGeneratedDiffResult = {
  diff: string;
  keptFiles: string[];
  omittedFiles: string[];
  charsSaved: number;
};

const DEFAULT_IGNORED_BASENAMES: readonly string[] = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "Cargo.lock",
  "bun.lockb",
  "bun.lock",
  "poetry.lock",
  "composer.lock",
];

const DEFAULT_IGNORED_SUFFIXES: readonly string[] = [
  ".min.js",
  ".min.css",
  ".map",
  ".snap",
  ".svg",
];

const DIFF_HEADER_PREFIX = "diff --git a/";
const DIFF_TARGET_MARKER = " b/";

type DiffSection = {
  path: string;
  text: string;
};

function normalizePathForMatch(filePath: string): string {
  return filePath.replace(/\\/g, "/").toLowerCase();
}

function basenameOf(filePath: string): string {
  const normalizedPath = normalizePathForMatch(filePath);
  const segments = normalizedPath.split("/");
  return segments[segments.length - 1] ?? normalizedPath;
}

export function isGeneratedOrLockfilePath(
  filePath: string,
  options?: FilterGeneratedDiffOptions,
): boolean {
  const normalizedPath = normalizePathForMatch(filePath);
  const basename = basenameOf(filePath);
  const ignoredBasenames = [
    ...DEFAULT_IGNORED_BASENAMES,
    ...(options?.extraIgnoredBasenames ?? []),
  ];
  const ignoredSuffixes = [
    ...DEFAULT_IGNORED_SUFFIXES,
    ...(options?.extraIgnoredSuffixes ?? []),
  ];

  return (
    ignoredBasenames.some((ignoredBasename) => basename === ignoredBasename.toLowerCase()) ||
    ignoredSuffixes.some((ignoredSuffix) => normalizedPath.endsWith(ignoredSuffix.toLowerCase()))
  );
}

function extractDiffTargetPath(line: string): string | null {
  if (!line.startsWith(DIFF_HEADER_PREFIX)) return null;

  const targetMarkerIndex = line.lastIndexOf(DIFF_TARGET_MARKER);
  if (targetMarkerIndex < DIFF_HEADER_PREFIX.length) return null;

  const targetPath = line.slice(targetMarkerIndex + DIFF_TARGET_MARKER.length);
  return targetPath.length > 0 ? targetPath : null;
}

function splitLinesPreservingEndings(input: string): string[] {
  const lines: string[] = [];
  let lineStart = 0;

  while (lineStart < input.length) {
    const newlineIndex = input.indexOf("\n", lineStart);
    if (newlineIndex === -1) {
      lines.push(input.slice(lineStart));
      break;
    }

    lines.push(input.slice(lineStart, newlineIndex + 1));
    lineStart = newlineIndex + 1;
  }

  return lines;
}

function stripTrailingNewline(line: string): string {
  return line.endsWith("\n") ? line.slice(0, -1) : line;
}

function splitDiffSections(input: string): { preamble: string; sections: DiffSection[] } {
  const sections: DiffSection[] = [];
  let preamble = "";
  let currentPath: string | null = null;
  let currentText = "";

  for (const lineWithEnding of splitLinesPreservingEndings(input)) {
    const targetPath = extractDiffTargetPath(stripTrailingNewline(lineWithEnding));

    if (targetPath !== null) {
      if (currentPath === null) {
        preamble = currentText;
      } else {
        sections.push({ path: currentPath, text: currentText });
      }

      currentPath = targetPath;
      currentText = lineWithEnding;
    } else {
      currentText += lineWithEnding;
    }
  }

  if (currentPath === null) {
    preamble = currentText;
  } else {
    sections.push({ path: currentPath, text: currentText });
  }

  return { preamble, sections };
}

function countAddedAndRemovedLines(sectionText: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;

  for (const line of sectionText.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }

  return { added, removed };
}

export function filterGeneratedDiffSections(
  rawDiff: string,
  options?: FilterGeneratedDiffOptions,
): FilterGeneratedDiffResult {
  const normalizedDiff = rawDiff.replace(/\r\n/g, "\n");
  const { preamble, sections } = splitDiffSections(normalizedDiff);
  const keptFiles: string[] = [];
  const omittedFiles: string[] = [];
  let diff = preamble;

  for (const section of sections) {
    if (!isGeneratedOrLockfilePath(section.path, options)) {
      keptFiles.push(section.path);
      diff += section.text;
      continue;
    }

    const { added, removed } = countAddedAndRemovedLines(section.text);
    omittedFiles.push(section.path);
    diff += `[omitted generated diff: ${section.path} (+${added}/-${removed} lines)]`;
    if (section.text.endsWith("\n")) diff += "\n";
  }

  return {
    diff,
    keptFiles,
    omittedFiles,
    charsSaved: Math.max(0, rawDiff.length - diff.length),
  };
}
