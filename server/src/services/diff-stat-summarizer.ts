export interface FileDiffStat {
  path: string;
  insertions: number;
  deletions: number;
  binary?: boolean;
}

export interface DiffStatSummary {
  totalFiles: number;
  totalInsertions: number;
  totalDeletions: number;
  binaryFiles: number;
  topFiles: FileDiffStat[];
  omittedFilesCount: number;
  summaryLine: string;
}

function sanitizeCount(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

export function summarizeDiffStats(
  files: readonly FileDiffStat[],
  maxTopFiles = 5,
): DiffStatSummary {
  const sanitizedFiles = files.map((file) => ({
    ...file,
    insertions: sanitizeCount(file.insertions),
    deletions: sanitizeCount(file.deletions),
  }));

  const totalFiles = sanitizedFiles.length;
  const totalInsertions = sanitizedFiles.reduce((total, file) => total + file.insertions, 0);
  const totalDeletions = sanitizedFiles.reduce((total, file) => total + file.deletions, 0);
  const binaryFiles = sanitizedFiles.filter((file) => file.binary === true).length;

  const sortedFiles = [...sanitizedFiles].sort((left, right) => {
    const churnDifference = (right.insertions + right.deletions) - (left.insertions + left.deletions);
    if (churnDifference !== 0) return churnDifference;
    return left.path.localeCompare(right.path);
  });

  const topFileLimit = Math.max(0, Math.floor(maxTopFiles));
  const topFiles = sortedFiles.slice(0, topFileLimit);
  const omittedFilesCount = Math.max(0, files.length - topFiles.length);
  const binarySummary = binaryFiles > 0 ? ` (${binaryFiles} binary)` : "";

  return {
    totalFiles,
    totalInsertions,
    totalDeletions,
    binaryFiles,
    topFiles,
    omittedFilesCount,
    summaryLine: `${totalFiles} files changed, +${totalInsertions}/-${totalDeletions}${binarySummary}`,
  };
}
