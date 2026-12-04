import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import type {
  DiskRetentionPolicyReport,
  EffectiveDiskRetentionPolicy,
} from "@paperclipai/shared/types/disk-retention";
import { resolveHomeAwarePath, resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { readConfigFile } from "../../config-file.js";
import { defaultIsBackupActive } from "../heartbeat-run-output-retention-shared.js";
import { assertContainedEntry, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

export interface DbDumpsRetentionOptions {
  dryRun?: boolean;
  backupDir?: string;
  isBackupActive?: (db: Db) => Promise<boolean>;
}

const VALID_DUMP_FILE_RE = /^(paperclip|paperwork|[a-z0-9_-]+)-.+\.(sql|sql\.gz|dump|dump\.gz|pgdump)$/i;

function resolveCanonicalBackupDir(explicitDir?: string): string {
  if (explicitDir) return path.resolve(explicitDir);
  const envDir = process.env.PAPERWORK_DB_BACKUP_DIR?.trim() || process.env.PAPERCLIP_DB_BACKUP_DIR?.trim();
  if (envDir) return resolveHomeAwarePath(envDir);
  const fileDir = readConfigFile()?.database.backup?.dir;
  if (fileDir) return resolveHomeAwarePath(fileDir);
  return path.resolve(resolvePaperclipInstanceRoot(), "data", "backups");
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
      policy: "db_dumps",
      dryRun,
      skippedReason: "disabled",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [],
    };
  }

  const backupDir = resolveCanonicalBackupDir(opts?.backupDir);
  const activeCheck = opts?.isBackupActive ?? defaultIsBackupActive;
  if (await activeCheck(db)) {
    return {
      policy: "db_dumps",
      dryRun,
      skippedReason: "backup_in_flight",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [],
    };
  }

  const report: DiskRetentionPolicyReport = {
    policy: "db_dumps",
    dryRun,
    candidateFiles: 0,
    deletedFiles: 0,
    freedBytes: 0,
    skippedProtected: 0,
    errors: [],
  };

  let realBackupDir: string | null = null;
  try {
    realBackupDir = await resolveAllowlistedRoot(backupDir);
  } catch (err) {
    report.errors.push(err instanceof Error ? err.message : String(err));
    return report;
  }
  if (!realBackupDir) return report;

  const entries = await fs.readdir(realBackupDir, { withFileTypes: true }).catch(() => []);
  if (entries.some((entry) => entry.name.endsWith(".partial"))) {
    return {
      ...report,
      skippedReason: "backup_in_flight",
    };
  }

  const validDumps: Array<{ name: string; filePath: string; mtimeMs: number; size: number }> = [];
  for (const entry of entries) {
    const filePath = path.join(realBackupDir, entry.name);
    const check = await assertContainedEntry(realBackupDir, filePath);
    if (!check.ok) {
      if (check.reason === "symlink" || check.reason === "outside_root") report.skippedProtected += 1;
      continue;
    }
    if (!check.lstat.isFile()) continue;
    if (!VALID_DUMP_FILE_RE.test(entry.name) || check.lstat.size <= 0) continue;
    validDumps.push({
      name: entry.name,
      filePath,
      mtimeMs: check.lstat.mtimeMs,
      size: check.lstat.size,
    });
  }

  validDumps.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  const kept = validDumps.slice(0, keep);
  const toPrune = validDumps.slice(keep);
  report.skippedProtected += kept.length;

  for (const item of toPrune) {
    report.candidateFiles += 1;
    try {
      const outcome = await safeUnlinkFile(realBackupDir, item.filePath, dryRun);
      if (!outcome.ok) {
        report.skippedProtected += 1;
        continue;
      }
      if (outcome.deleted) report.deletedFiles += 1;
      report.freedBytes += outcome.bytes;
    } catch (err) {
      report.errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return report;
}
