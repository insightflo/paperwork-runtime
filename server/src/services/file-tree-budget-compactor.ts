export type CompactFileTreeOptions = {
  maxDepth?: number;
  maxEntriesPerDir?: number;
  maxTotalLines?: number;
};

export type CompactFileTreeResult = {
  lines: string[];
  totalPaths: number;
  keptPaths: number;
  omittedPaths: number;
  truncated: boolean;
};

type DeepGroup = {
  prefix: string;
  count: number;
};

type DirectoryGroup = {
  directory: string;
  paths: string[];
};

type GroupReference =
  | { kind: "deep"; key: string }
  | { kind: "directory"; key: string };

type CompactedLine = {
  text: string;
  exactPath: boolean;
};

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_ENTRIES_PER_DIR = 8;
const DEFAULT_MAX_TOTAL_LINES = 60;

function sanitizePositiveInteger(value: number | undefined, defaultValue: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function normalizePath(rawPath: string): string {
  let path = rawPath.replace(/\\/g, "/");

  while (path.startsWith("./")) {
    path = path.slice(2);
  }

  return path.replace(/^\/+/, "").replace(/\/+$/, "");
}

function normalizePathList(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalizedPaths: string[] = [];

  for (const rawPath of paths) {
    if (rawPath === "") {
      continue;
    }

    const normalizedPath = normalizePath(rawPath);
    if (normalizedPath === "" || seen.has(normalizedPath)) {
      continue;
    }

    seen.add(normalizedPath);
    normalizedPaths.push(normalizedPath);
  }

  return normalizedPaths;
}

function pathSegments(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function directoryOverflowLine(directory: string, omittedCount: number): string {
  return `${directory}/... (+${omittedCount} more)`;
}

function countExactPathLines(lines: readonly CompactedLine[]): number {
  let count = 0;
  for (const line of lines) {
    if (line.exactPath) {
      count += 1;
    }
  }
  return count;
}

function compactNormalizedPaths(
  paths: readonly string[],
  maxDepth: number,
  maxEntriesPerDir: number,
): CompactedLine[] {
  const deepGroups = new Map<string, DeepGroup>();
  const directoryGroups = new Map<string, DirectoryGroup>();
  const groupOrder: GroupReference[] = [];

  for (const path of paths) {
    const segments = pathSegments(path);

    if (segments.length > maxDepth) {
      const prefix = segments.slice(0, maxDepth).join("/");
      const existingGroup = deepGroups.get(prefix);

      if (existingGroup) {
        existingGroup.count += 1;
      } else {
        deepGroups.set(prefix, { prefix, count: 1 });
        groupOrder.push({ kind: "deep", key: prefix });
      }
      continue;
    }

    const directory = segments.length === 1
      ? "."
      : segments.slice(0, -1).join("/");
    const existingGroup = directoryGroups.get(directory);

    if (existingGroup) {
      existingGroup.paths.push(path);
    } else {
      directoryGroups.set(directory, { directory, paths: [path] });
      groupOrder.push({ kind: "directory", key: directory });
    }
  }

  const lines: CompactedLine[] = [];

  for (const reference of groupOrder) {
    if (reference.kind === "deep") {
      const group = deepGroups.get(reference.key);
      if (!group) {
        continue;
      }
      lines.push({
        text: `${group.prefix}/... (+${group.count} deep files)`,
        exactPath: false,
      });
      continue;
    }

    const group = directoryGroups.get(reference.key);
    if (!group) {
      continue;
    }

    const keptPaths = group.paths.slice(0, maxEntriesPerDir);
    for (const path of keptPaths) {
      lines.push({ text: path, exactPath: true });
    }

    const omittedCount = group.paths.length - keptPaths.length;
    if (omittedCount > 0) {
      lines.push({
        text: directoryOverflowLine(group.directory, omittedCount),
        exactPath: false,
      });
    }
  }

  return lines;
}

function applyTotalLineCap(
  lines: readonly CompactedLine[],
  maxTotalLines: number,
  totalPaths: number,
): { lines: CompactedLine[]; keptPaths: number } {
  if (lines.length <= maxTotalLines) {
    return { lines: [...lines], keptPaths: countExactPathLines(lines) };
  }

  const visibleLines = lines.slice(0, Math.max(0, maxTotalLines - 1));
  const keptPaths = countExactPathLines(visibleLines);
  const omittedPaths = totalPaths - keptPaths;

  if (omittedPaths === 0) {
    return {
      lines: lines.slice(0, maxTotalLines),
      keptPaths,
    };
  }

  return {
    lines: [
      ...visibleLines,
      {
        text: `... (+${omittedPaths} more paths omitted)`,
        exactPath: false,
      },
    ],
    keptPaths,
  };
}

export function compactFilePathList(
  paths: readonly string[],
  options?: CompactFileTreeOptions,
): CompactFileTreeResult {
  const maxDepth = sanitizePositiveInteger(options?.maxDepth, DEFAULT_MAX_DEPTH);
  const maxEntriesPerDir = sanitizePositiveInteger(
    options?.maxEntriesPerDir,
    DEFAULT_MAX_ENTRIES_PER_DIR,
  );
  const maxTotalLines = sanitizePositiveInteger(
    options?.maxTotalLines,
    DEFAULT_MAX_TOTAL_LINES,
  );
  const normalizedPaths = normalizePathList(paths);
  const compactedLines = compactNormalizedPaths(
    normalizedPaths,
    maxDepth,
    maxEntriesPerDir,
  );
  const totalPaths = normalizedPaths.length;
  const capped = applyTotalLineCap(compactedLines, maxTotalLines, totalPaths);
  const omittedPaths = totalPaths - capped.keptPaths;

  return {
    lines: capped.lines.map((line) => line.text),
    totalPaths,
    keptPaths: capped.keptPaths,
    omittedPaths,
    truncated: omittedPaths > 0,
  };
}
