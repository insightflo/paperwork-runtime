import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import type {
  DiskRetentionPolicyReport,
  EffectiveDiskRetentionPolicy,
} from "@paperclipai/shared/types/disk-retention";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { isRunLogFileProtected, loadProtectedRunLogSet } from "./active-guards.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, pruneEmptySubdirs, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

export interface RunLogRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  runLogBaseDir?: string;
}

const RUN_LOG_FILE_RE = /\.(ndjson|ndjson\.gz)$/i;

export async function runRunLogsRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: RunLogRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionDays = policy.runLogRetentionDays.value;
  if (retentionDays <= 0) {
    return {
      policy: "run_logs",
      dryRun,
      skippedReason: "disabled",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [],
    };
  }

  let protectedSet;
  try {
    protectedSet = await loadProtectedRunLogSet(db);
  } catch (err) {
    return {
      policy: "run_logs",
      dryRun,
      skippedReason: "db_guard_failed",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const env = opts?.env ?? process.env;
  const baseDir = opts?.runLogBaseDir
    ? path.resolve(opts.runLogBaseDir)
    : env.RUN_LOG_BASE_PATH?.trim()
      ? path.resolve(env.RUN_LOG_BASE_PATH.trim())
      : path.resolve(resolvePaperclipInstanceRoot(), "data", "run-logs");

  const report: DiskRetentionPolicyReport = {
    policy: "run_logs",
    dryRun,
    candidateFiles: 0,
    deletedFiles: 0,
    freedBytes: 0,
    skippedProtected: 0,
    permissionDeniedCount: 0,
    errors: [],
  };

  let realRoot: string | null = null;
  try {
    realRoot = await resolveAllowlistedRoot(baseDir);
  } catch (err) {
    recordPolicyFsError(report, err, baseDir);
    return report;
  }
  if (!realRoot) return report;

  const cutoffMs = (opts?.now ?? new Date()).getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const walk = async (dirPath: string): Promise<void> => {
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch((err) => {
      recordPolicyFsError(report, err, dirPath);
      return [];
    });
    for (const entry of entries) {
      const entryPath = path.join(dirPath, entry.name);
      let check;
      try {
        check = await assertContainedEntry(realRoot!, entryPath);
      } catch (err) {
        recordPolicyFsError(report, err, entryPath);
        report.skippedProtected += 1;
        continue;
      }
      if (!check.ok) {
        if (check.reason === "symlink" || check.reason === "outside_root") report.skippedProtected += 1;
        continue;
      }
      if (check.lstat.isDirectory()) {
        await walk(check.realCandidate);
        continue;
      }
      if (!check.lstat.isFile() || !RUN_LOG_FILE_RE.test(entry.name)) continue;
      if (check.lstat.mtimeMs >= cutoffMs) continue;
      const relPath = path.relative(realRoot!, check.realCandidate);
      if (isRunLogFileProtected(relPath, entry.name, protectedSet)) {
        report.skippedProtected += 1;
        continue;
      }
      report.candidateFiles += 1;
      const outcome = await safeUnlinkFile(realRoot!, entryPath, dryRun);
      if (!outcome.ok) {
        if (outcome.reason === "permission_denied" || outcome.reason === "busy_or_locked") {
          recordPolicyFsError(report, outcome.errorCode ?? outcome.reason, entryPath);
        }
        report.skippedProtected += 1;
        continue;
      }
      if (outcome.deleted) report.deletedFiles += 1;
      report.freedBytes += outcome.bytes;
    }
  };

  try {
    await walk(realRoot);
    if (!dryRun) {
      await pruneEmptySubdirs(realRoot, realRoot, false);
    }
  } catch (err) {
    recordPolicyFsError(report, err, realRoot);
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
