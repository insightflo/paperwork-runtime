export type CompactGitStatusOptions = {
  maxFilesPerDir?: number;
  maxTotalLines?: number;
};

export type CompactGitStatusResult = {
  text: string;
  totalEntries: number;
  keptEntries: number;
  omittedEntries: number;
  truncated: boolean;
  charsSaved: number;
};

type StatusEntry = {
  line: string;
  directory: string;
};

const STATUS_LINE_PATTERN = /^([ MADRCU?!]{2}) (.+)$/;

function sanitizePositiveInteger(value: number | undefined, defaultValue: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.floor(value);
}

function normalizeLines(rawStatus: string): string[] {
  const lines = rawStatus.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function parentDirectory(rawPath: string): string {
  const renameSeparatorIndex = rawPath.lastIndexOf(" -> ");
  const effectivePath = renameSeparatorIndex === -1
    ? rawPath
    : rawPath.slice(renameSeparatorIndex + 4);
  const withoutTrailingSlashes = effectivePath.replace(/\/+$/, "");
  const path = withoutTrailingSlashes === "" ? effectivePath : withoutTrailingSlashes;
  const slashIndex = path.lastIndexOf("/");

  if (slashIndex === -1) {
    return ".";
  }
  if (slashIndex === 0) {
    return "/";
  }
  return path.slice(0, slashIndex);
}

function parseStatusLines(lines: string[]): { headers: string[]; entries: StatusEntry[] } {
  const headers: string[] = [];
  const entries: StatusEntry[] = [];
  let index = 0;

  while (index < lines.length && lines[index].startsWith("## ")) {
    headers.push(lines[index]);
    index += 1;
  }

  for (; index < lines.length; index += 1) {
    const line = lines[index];
    const match = STATUS_LINE_PATTERN.exec(line);
    if (!match) {
      continue;
    }
    entries.push({
      line,
      directory: parentDirectory(match[2]),
    });
  }

  return { headers, entries };
}

function groupEntries(entries: StatusEntry[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();

  for (const entry of entries) {
    const existing = groups.get(entry.directory);
    if (existing) {
      existing.push(entry.line);
    } else {
      groups.set(entry.directory, [entry.line]);
    }
  }

  return groups;
}

function directorySummaryLine(directory: string, extra: number): string {
  const target = directory === "." ? "root" : `${directory}/`;
  return `   ... (${extra} more in ${target})`;
}

function countEntryLines(lines: string[]): number {
  let count = 0;
  for (const line of lines) {
    if (STATUS_LINE_PATTERN.test(line)) {
      count += 1;
    }
  }
  return count;
}

export function compactGitStatusShort(
  rawStatus: string,
  options?: CompactGitStatusOptions,
): CompactGitStatusResult {
  const maxFilesPerDir = sanitizePositiveInteger(options?.maxFilesPerDir, 5);
  const maxTotalLines = sanitizePositiveInteger(options?.maxTotalLines, 40);
  const { headers, entries } = parseStatusLines(normalizeLines(rawStatus));
  const groups = groupEntries(entries);
  const compactedLines = [...headers];
  let keptWithoutGlobalCap = 0;

  for (const [directory, groupEntries] of groups) {
    const kept = groupEntries.slice(0, maxFilesPerDir);
    compactedLines.push(...kept);
    keptWithoutGlobalCap += kept.length;

    const extra = groupEntries.length - kept.length;
    if (extra > 0) {
      compactedLines.push(directorySummaryLine(directory, extra));
    }
  }

  const totalEntries = entries.length;
  let text: string;
  let keptEntries: number;

  if (compactedLines.length <= maxTotalLines) {
    text = compactedLines.join("\n");
    keptEntries = keptWithoutGlobalCap;
  } else {
    const visibleLines = compactedLines.slice(0, Math.max(0, maxTotalLines - 1));
    keptEntries = countEntryLines(visibleLines);
    const omittedEntries = totalEntries - keptEntries;

    if (omittedEntries > 0) {
      visibleLines.push(`... (${omittedEntries} more entries omitted)`);
      text = visibleLines.join("\n");
    } else {
      text = compactedLines.slice(0, maxTotalLines).join("\n");
    }
  }

  const omittedEntries = totalEntries - keptEntries;

  return {
    text,
    totalEntries,
    keptEntries,
    omittedEntries,
    truncated: omittedEntries > 0,
    charsSaved: Math.max(0, rawStatus.length - text.length),
  };
}
