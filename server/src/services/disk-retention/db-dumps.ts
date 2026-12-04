import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { classifyDumpBundleTier, groupDumpBundleFiles } from "@paperclipai/shared/disk-retention/dump-tiers";
import type { DiskRetentionPolicyReport, EffectiveDiskRetentionPolicy } from "@paperclipai/shared/types/disk-retention";
import { readConfigFile } from "../../config-file.js";
import { resolveHomeAwarePath } from "../../home-paths.js";
import { defaultIsBackupActive } from "../heartbeat-run-output-retention-shared.js";
import { resolveEffectiveInstanceRoot } from "./artifact-resolver.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

export interface DbDumpsRetentionOptions {
  dryRun?: boolean;
  backupDir?: string;
  isBackupActive?: (db: Db) => Promise<boolean>;
}

interface ContainedDumpEntry {
  name: string;
  filePath: string;
  mtimeMs: number;
  size: number;
}

function resolveCanonicalBackupDir(explicitDir?: string): string {
  if (explicitDir) return path.resolve(explicitDir);
  const envDir = process.env.PAPERWORK_DB_BACKUP_DIR?.trim() || process.env.PAPERCLIP_DB_BACKUP_DIR?.trim();
  if (envDir) return resolveHomeAwarePath(envDir);
  const fileDir = readConfigFile()?.database.backup?.dir;
  if (fileDir) return resolveHomeAwarePath(fileDir);
  return path.resolve(resolveEffectiveInstanceRoot(), "data", "backups");
}

export async function runDbDumpsRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: DbDumpsRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const keep = policy.dbDumpKeep.value;
  if (keep <= 0) {
    return {
      policy: "db_dumps", dryRun, skippedReason: "disabled",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, errors: [],
    };
  }

  const backupDir = resolveCanonicalBackupDir(opts?.backupDir);
  const activeCheck = opts?.isBackupActive ?? defaultIsBackupActive;
  if (await activeCheck(db)) {
    return {
      policy: "db_dumps", dryRun, skippedReason: "backup_in_flight",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, errors: [],
    };
  }

  const report: DiskRetentionPolicyReport = {
    policy: "db_dumps", dryRun,
    candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, permissionDeniedCount: 0, errors: [],
  };

  let realBackupDir: string | null = null;
  try {
    realBackupDir = await resolveAllowlistedRoot(backupDir);
  } catch (err) {
    recordPolicyFsError(report, err, backupDir);
    return report;
  }
  if (!realBackupDir) return report;

  const entries = await fs.readdir(realBackupDir, { withFileTypes: true }).catch((err) => {
    recordPolicyFsError(report, err, realBackupDir!);
    return [];
  });
  if (entries.some((entry) => entry.name.endsWith(".partial"))) {
    return { ...report, skippedReason: "backup_in_flight" };
  }

  const contained: ContainedDumpEntry[] = [];
  for (const entry of entries) {
    const filePath = path.join(realBackupDir, entry.name);
    let check;
    try {
      check = await assertContainedEntry(realBackupDir, filePath);
    } catch (err) {
      recordPolicyFsError(report, err, filePath);
      report.skippedProtected += 1;
      continue;
    }
    if (!check.ok) {
      if (check.reason === "symlink" || check.reason === "outside_root") report.skippedProtected += 1;
      continue;
    }
    if (!check.lstat.isFile()) continue;
    contained.push({ name: entry.name, filePath, mtimeMs: check.lstat.mtimeMs, size: check.lstat.size });
  }

  const groups = groupDumpBundleFiles(contained);
  const dailyBundles: Array<{ stem: string; primary: ContainedDumpEntry; sidecars: ContainedDumpEntry[] }> = [];

  for (const group of groups) {
    if (!group.primary || group.primary.size <= 0) continue;
    let rawMetaJson: string | null | undefined;
    let metaReadError = false;
    if (group.metaEntry) {
      try {
        rawMetaJson = await fs.readFile(group.metaEntry.filePath, "utf8");
      } catch {
        metaReadError = true;
      }
    }
    const tierInfo = classifyDumpBundleTier({
      filename: group.primary.name,
      rawMetaJson,
      metaReadError,
    });
    if (tierInfo.protected) {
      report.skippedProtected += 1;
      continue;
    }
    dailyBundles.push({ stem: group.stem, primary: group.primary, sidecars: group.sidecars });
  }

  dailyBundles.sort((a, b) => (b.primary.mtimeMs - a.primary.mtimeMs) || b.stem.localeCompare(a.stem));
  const kept = dailyBundles.slice(0, keep);
  const toPrune = dailyBundles.slice(keep);
  report.skippedProtected += kept.length;

  for (const bundle of toPrune) {
    const members = [bundle.primary, ...bundle.sidecars];
    let allContained = true;
    for (const member of members) {
      try {
        const check = await assertContainedEntry(realBackupDir, member.filePath);
        if (!check.ok || !check.lstat.isFile()) {
          allContained = false;
          break;
        }
      } catch (err) {
        recordPolicyFsError(report, err, member.filePath);
        allContained = false;
        break;
      }
    }
    if (!allContained) {
      report.skippedProtected += 1;
      continue;
    }

    for (const member of members) {
      report.candidateFiles += 1;
      try {
        const outcome = await safeUnlinkFile(realBackupDir, member.filePath, dryRun);
        if (!outcome.ok) {
          if (outcome.reason === "permission_denied" || outcome.reason === "busy_or_locked") {
            recordPolicyFsError(report, outcome.errorCode ?? outcome.reason, member.filePath);
          }
          report.skippedProtected += 1;
          continue;
        }
        if (outcome.deleted) report.deletedFiles += 1;
        report.freedBytes += outcome.bytes;
      } catch (err) {
        recordPolicyFsError(report, err, member.filePath);
      }
    }
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
