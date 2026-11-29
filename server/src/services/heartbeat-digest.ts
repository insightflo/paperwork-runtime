export const DEFAULT_MAX_DIGEST_RUNS = 5;
export const DEFAULT_MAX_DIGEST_CHARS = 1800;

export interface HeartbeatRunDigestEntry {
  runId: string;
  status: string;
  summary: string;
  tokensUsed?: number;
  finishedAtMs: number;
}

export interface HeartbeatDigestResult {
  digest: string;
  includedRuns: number;
  omittedRuns: number;
  totalTokensRepresented: number;
  truncated: boolean;
}

function normalizeDigestLimit(value: number | undefined, defaultValue: number): number {
  if (value === undefined || !Number.isFinite(value)) return defaultValue;
  return Math.max(0, Math.floor(value));
}

function normalizeSummary(summary: string): string {
  return summary.replace(/[\r\n]+/g, " ").trim();
}

export function buildCompactHeartbeatDigest(
  runs: HeartbeatRunDigestEntry[],
  opts?: { maxRuns?: number; maxChars?: number },
): HeartbeatDigestResult {
  const maxRuns = normalizeDigestLimit(opts?.maxRuns, DEFAULT_MAX_DIGEST_RUNS);
  const maxChars = normalizeDigestLimit(opts?.maxChars, DEFAULT_MAX_DIGEST_CHARS);

  const sortedRuns = [...runs].sort((a, b) => {
    if (a.finishedAtMs !== b.finishedAtMs) return b.finishedAtMs - a.finishedAtMs;
    if (a.runId < b.runId) return -1;
    if (a.runId > b.runId) return 1;
    return 0;
  });
  const included = sortedRuns.slice(0, maxRuns);
  const omittedRuns = sortedRuns.length - included.length;
  const totalTokensRepresented = included.reduce(
    (sum, run) => sum + (typeof run.tokensUsed === "number" && run.tokensUsed >= 0 ? run.tokensUsed : 0),
    0,
  );

  const lines = included.map((run) => `- [${run.status}] ${run.runId.slice(0, 8)}: ${normalizeSummary(run.summary)}`);
  if (omittedRuns > 0) {
    lines.push(`... ${omittedRuns} more ${omittedRuns === 1 ? "run" : "runs"} omitted`);
  }

  const fullDigest = lines.join("\n");
  const truncated = fullDigest.length > maxChars;
  return {
    digest: truncated ? fullDigest.slice(0, maxChars) : fullDigest,
    includedRuns: included.length,
    omittedRuns,
    totalTokensRepresented,
    truncated,
  };
}
