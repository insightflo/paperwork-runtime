import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperwork/db";
import type { DiskRetentionPolicyReport, EffectiveDiskRetentionPolicy } from "@paperwork/shared/types/disk-retention";
import {
  pruneExpiredArchiveFiles, resolveRunLogArchiveConfig, writeAtomicLogArchive, type RunLogArchiveConfig,
} from "../log-archive-config.js";
import { isRunLogFileProtected, loadProtectedRunLogSet } from "./active-guards.js";
import { resolveEffectiveInstanceRoot } from "./artifact-resolver.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, pruneEmptySubdirs, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

export interface RunLogRetentionOptions {
  dryRun?: boolean; now?: Date; env?: NodeJS.ProcessEnv; instanceRoot?: string;
  runLogBaseDir?: string; writeArchive?: typeof writeAtomicLogArchive;
}

const RUN_LOG_FILE_RE = /\.(ndjson|ndjson\.gz)$/i;

function toRunLogArchiveBase(relPath: string): string {
  const safe = relPath.replace(/\.(ndjson\.gz|ndjson)$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return !safe || safe === "." || safe === ".." ? `run-log-${randomUUID().slice(0, 8)}` : safe;
}

async function writePrecompressedArchiveAtomic(archiveDir: string, filenameBase: string, gzPayload: Buffer): Promise<void> {
  const archiveName = `${filenameBase}.ndjson.gz`;
  const archivePath = path.join(archiveDir, archiveName);
  const checksumPath = path.join(archiveDir, `${filenameBase}.sha256`);
  const sha256 = createHash("sha256").update(gzPayload).digest("hex");
  await fs.mkdir(archiveDir, { recursive: true });
  const suffix = `${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const [archiveTmp, checksumTmp] = [`${archivePath}.${suffix}`, `${checksumPath}.${suffix}`];
  const writeOne = async (target: string, tmp: string, data: Buffer | string) => {
    const fh = await fs.open(tmp, "w", 0o600);
    try { await fh.writeFile(data); await fh.chmod(0o600); await fh.sync(); } finally { await fh.close(); }
    await fs.rename(tmp, target);
  };
  let archiveRenamed = false;
  try {
    await writeOne(archivePath, archiveTmp, gzPayload);
    archiveRenamed = true;
    await writeOne(checksumPath, checksumTmp, `${sha256}  ${archiveName}\n`);
  } catch (err) {
    await Promise.all([
      fs.unlink(archiveTmp).catch(() => {}),
      fs.unlink(checksumTmp).catch(() => {}),
      archiveRenamed ? fs.unlink(archivePath).catch(() => {}) : Promise.resolve(),
    ]);
    throw err;
  }
}

async function archiveRunLogFile(
  realFilePath: string, relPath: string, cfg: RunLogArchiveConfig,
  writeArchive: typeof writeAtomicLogArchive = writeAtomicLogArchive,
): Promise<void> {
  const payload = await fs.readFile(realFilePath);
  const filenameBase = toRunLogArchiveBase(relPath);
  if (realFilePath.toLowerCase().endsWith(".gz")) {
    await writePrecompressedArchiveAtomic(cfg.archiveDir, filenameBase, payload);
    return;
  }
  await writeArchive({ archiveDir: cfg.archiveDir, filenameBase, payload, compress: cfg.compress, extension: "ndjson" });
}

export async function runRunLogsRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: RunLogRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionDays = policy.runLogRetentionDays.value;
  if (retentionDays <= 0) {
    return {
      policy: "run_logs", dryRun, skippedReason: "disabled",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, errors: [],
    };
  }

  let protectedSet;
  try {
    protectedSet = await loadProtectedRunLogSet(db);
  } catch (err) {
    return {
      policy: "run_logs", dryRun, skippedReason: "db_guard_failed",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const env = opts?.env ?? process.env;
  const now = opts?.now ?? new Date();
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: opts?.instanceRoot, env });
  const archiveCfg = resolveRunLogArchiveConfig(env, instanceRoot);
  const baseDir = opts?.runLogBaseDir
    ? path.resolve(opts.runLogBaseDir)
    : archiveCfg.runLogBasePath ?? path.resolve(instanceRoot, "data", "run-logs");

  const report: DiskRetentionPolicyReport = {
    policy: "run_logs", dryRun,
    candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0,
    permissionDeniedCount: 0, errors: [],
  };

  let realRoot: string | null = null;
  try {
    realRoot = await resolveAllowlistedRoot(baseDir);
  } catch (err) {
    recordPolicyFsError(report, err, baseDir);
    return report;
  }
  if (!realRoot) return report;

  const cutoffMs = now.getTime() - retentionDays * 86_400_000;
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
      if (check.lstat.isDirectory()) { await walk(check.realCandidate); continue; }
      if (!check.lstat.isFile() || !RUN_LOG_FILE_RE.test(entry.name) || check.lstat.mtimeMs >= cutoffMs) continue;
      const relPath = path.relative(realRoot!, check.realCandidate);
      if (isRunLogFileProtected(relPath, entry.name, protectedSet)) { report.skippedProtected += 1; continue; }
      report.candidateFiles += 1;
      if (!dryRun && archiveCfg.enabled) {
        try {
          await archiveRunLogFile(check.realCandidate, relPath, archiveCfg, opts?.writeArchive);
        } catch (err) {
          recordPolicyFsError(report, err, entryPath);
          report.skippedProtected += 1;
          continue;
        }
      }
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
    if (!dryRun) await pruneEmptySubdirs(realRoot, realRoot, false);
  } catch (err) {
    recordPolicyFsError(report, err, realRoot);
  }

  if (!dryRun && archiveCfg.enabled && archiveCfg.retentionDays > 0) {
    try {
      await pruneExpiredArchiveFiles(archiveCfg.archiveDir, archiveCfg.retentionDays, now);
    } catch (err) {
      recordPolicyFsError(report, err, archiveCfg.archiveDir);
    }
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
