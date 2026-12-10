import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperwork/db";
import type { DiskRetentionPolicyReport, EffectiveDiskRetentionPolicy } from "@paperwork/shared/types/disk-retention";
import { DISK_RETENTION_DEFAULTS } from "@paperwork/shared/validators/disk-retention";
import { readConfigFile } from "../../config-file.js";
import { resolveHomeAwarePath } from "../../home-paths.js";
import {
  pruneExpiredArchiveFiles,
  resolveServiceLogArchiveConfig,
  writeAtomicLogArchive,
} from "../log-archive-config.js";
import { resolveArtifactClassRoots, resolveEffectiveInstanceRoot } from "./artifact-resolver.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, resolveAllowlistedRoot } from "./path-guard.js";
import { quarantineEntry } from "./quarantine.js";

export interface ServiceLogRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
  logsDir?: string;
  writeArchive?: typeof writeAtomicLogArchive;
}

const ROTATED_LOG_RE = /^server\.log\..+$/;

function formatRotationStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function toServiceArchiveBase(fileName: string): string {
  const safe = fileName.replace(/\.log$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return !safe || safe === "." || safe === ".." ? `service-log-${randomUUID().slice(0, 8)}` : safe;
}

async function resolveRotatedLogPath(realLogDir: string, now: Date): Promise<string> {
  const base = `server.log.${formatRotationStamp(now)}`;
  const primary = path.join(realLogDir, `${base}.log`);
  if (!(await fs.lstat(primary).catch(() => null))) return primary;
  for (let i = 1; i <= 99; i += 1) {
    const candidate = path.join(realLogDir, `${base}-${i}.log`);
    if (!(await fs.lstat(candidate).catch(() => null))) return candidate;
  }
  return path.join(realLogDir, `${base}-${Date.now()}.log`);
}

async function resolveServiceLogDirs(
  db: Db,
  opts: ServiceLogRetentionOptions | undefined,
  envLogDir: string | undefined,
): Promise<string[]> {
  if (opts?.logsDir) return [path.resolve(opts.logsDir)];
  const env = opts?.env ?? process.env;
  if (envLogDir && (!opts?.instanceRoot || opts?.env !== undefined)) return [envLogDir];
  if (!opts?.instanceRoot) {
    const cfgDir = readConfigFile()?.logging.logDir?.trim();
    if (cfgDir) return [resolveHomeAwarePath(cfgDir)];
  }
  return resolveArtifactClassRoots(db, "service_log", { instanceRoot: opts?.instanceRoot, env });
}

export async function runServiceLogsRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: ServiceLogRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionDays = policy.serviceLogRetentionDays.value;
  const maxMb = policy.serviceLogMaxMb.value;
  if (retentionDays <= 0 && maxMb <= 0) {
    return {
      policy: "service_log", dryRun, skippedReason: "disabled",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, errors: [],
    };
  }

  const now = opts?.now ?? new Date();
  const cutoffMs = retentionDays > 0 ? now.getTime() - retentionDays * 86_400_000 : 0;
  const maxBytes = maxMb > 0 ? maxMb * 1024 * 1024 : 0;
  const graceDays = policy.quarantineGraceDays?.value ?? DISK_RETENTION_DEFAULTS.quarantineGraceDays;
  const env = opts?.env ?? process.env;
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: opts?.instanceRoot, env });
  const archiveCfg = resolveServiceLogArchiveConfig(env, instanceRoot);
  const writeArchive = opts?.writeArchive ?? writeAtomicLogArchive;
  const report: DiskRetentionPolicyReport = {
    policy: "service_log", dryRun,
    candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0,
    quarantinedFiles: 0, permissionDeniedCount: 0, errors: [],
  };

  const logDirs = await resolveServiceLogDirs(db, opts, archiveCfg.logDir);
  const visited = new Set<string>();

  for (const rawDir of logDirs) {
    let realRoot: string | null = null;
    try {
      realRoot = await resolveAllowlistedRoot(rawDir);
    } catch (err) {
      recordPolicyFsError(report, err, rawDir);
      continue;
    }
    if (!realRoot || visited.has(realRoot)) continue;
    visited.add(realRoot);

    const activeLogPath = path.join(realRoot, "server.log");
    const activeCheck = await assertContainedEntry(realRoot, activeLogPath).catch((err) => {
      recordPolicyFsError(report, err, activeLogPath);
      return null;
    });
    if (activeCheck && !activeCheck.ok && (activeCheck.reason === "symlink" || activeCheck.reason === "outside_root")) {
      report.skippedProtected += 1;
    } else if (activeCheck?.ok && activeCheck.lstat.isFile() && maxBytes > 0 && activeCheck.lstat.size > maxBytes) {
      report.candidateFiles += 1;
      if (!dryRun) {
        try {
          const rotatedPath = await resolveRotatedLogPath(realRoot, now);
          await fs.copyFile(activeCheck.realCandidate, rotatedPath);
          await fs.truncate(activeCheck.realCandidate, 0);
        } catch (err) {
          recordPolicyFsError(report, err, activeLogPath);
        }
      }
    }

    if (retentionDays <= 0) continue;
    for (const entry of await fs.readdir(realRoot, { withFileTypes: true }).catch((err) => {
      recordPolicyFsError(report, err, realRoot!);
      return [];
    })) {
      if (!ROTATED_LOG_RE.test(entry.name) || entry.name.endsWith(".tmp")) continue;
      const entryPath = path.join(realRoot, entry.name);
      const check = await assertContainedEntry(realRoot, entryPath).catch((err) => {
        recordPolicyFsError(report, err, entryPath);
        return null;
      });
      if (!check || !check.ok) {
        if (check && (check.reason === "symlink" || check.reason === "outside_root")) report.skippedProtected += 1;
        continue;
      }
      if (!check.lstat.isFile() || check.lstat.mtimeMs >= cutoffMs) continue;
      if (!dryRun && archiveCfg.enabled) {
        try {
          const payload = await fs.readFile(check.realCandidate);
          await writeArchive({
            archiveDir: archiveCfg.archiveDir,
            filenameBase: toServiceArchiveBase(entry.name),
            payload,
            compress: archiveCfg.compress,
            extension: "log",
          });
        } catch (err) {
          recordPolicyFsError(report, err, entryPath);
          report.skippedProtected += 1;
          continue;
        }
      }
      const outcome = await quarantineEntry({
        rootDir: realRoot, targetPath: entryPath, classId: "service_log", graceDays, now, dryRun, instanceRoot,
      });
      if (!outcome.ok) {
        if (outcome.errorCategory === "permission_denied" || outcome.errorCategory === "busy_or_locked") {
          recordPolicyFsError(report, outcome.errorCode ?? outcome.errorCategory, entryPath);
        } else if (outcome.errorCategory) {
          recordPolicyFsError(report, outcome.reason ?? outcome.errorCategory, entryPath);
        }
        report.skippedProtected += 1;
        continue;
      }
      report.candidateFiles += outcome.files;
      report.freedBytes += outcome.bytes;
      if (outcome.quarantined) report.quarantinedFiles = (report.quarantinedFiles ?? 0) + outcome.files;
      if (outcome.deleted) report.deletedFiles += outcome.files;
    }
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
