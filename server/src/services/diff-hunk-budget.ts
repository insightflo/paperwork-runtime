export const DEFAULT_MAX_DIFF_CHARS = 12_000;

export interface FileDiffEntry {
  path: string;
  diff: string;
  isBinary?: boolean;
}

export interface DiffBudgetResult {
  included: FileDiffEntry[];
  skippedPaths: Array<{
    path: string;
    reason: "lockfile" | "generated" | "binary" | "over_budget";
  }>;
  totalChars: number;
}

const LOCKFILE_BASENAMES = new Set([
  "pnpm-lock.yaml",
  "Cargo.lock",
  "package-lock.json",
  "yarn.lock",
]);

function normalizeDiffPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

export function isLowSignalDiffPath(filePath: string): "lockfile" | "generated" | null {
  const normalizedPath = normalizeDiffPath(filePath);
  const segments = normalizedPath.split("/").filter((segment) => segment.length > 0);
  const basename = segments[segments.length - 1] ?? normalizedPath;

  if (LOCKFILE_BASENAMES.has(basename)) return "lockfile";
  if (
    basename.endsWith(".min.js")
    || basename.endsWith(".min.css")
    || basename.endsWith(".map")
    || basename.endsWith(".snap")
    || segments.includes("dist")
    || segments.includes("build")
  ) {
    return "generated";
  }
  return null;
}

export function selectDiffEntriesWithinBudget(
  entries: FileDiffEntry[],
  maxChars = DEFAULT_MAX_DIFF_CHARS,
): DiffBudgetResult {
  const included: FileDiffEntry[] = [];
  const skippedPaths: DiffBudgetResult["skippedPaths"] = [];
  let totalChars = 0;

  for (const entry of entries) {
    if (entry.isBinary === true) {
      skippedPaths.push({ path: entry.path, reason: "binary" });
      continue;
    }

    const lowSignalReason = isLowSignalDiffPath(entry.path);
    if (lowSignalReason !== null) {
      skippedPaths.push({ path: entry.path, reason: lowSignalReason });
      continue;
    }

    if (totalChars + entry.diff.length <= maxChars) {
      included.push(entry);
      totalChars += entry.diff.length;
    } else {
      skippedPaths.push({ path: entry.path, reason: "over_budget" });
    }
  }

  return { included, skippedPaths, totalChars };
}
