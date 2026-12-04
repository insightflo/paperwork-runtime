import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import type { DiskRetentionPolicyReport, EffectiveDiskRetentionPolicy } from "@paperclipai/shared/types/disk-retention";
import { DISK_RETENTION_DEFAULTS } from "@paperclipai/shared/validators/disk-retention";
import { resolveArtifactClassRoots, resolveEffectiveInstanceRoot } from "./artifact-resolver.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import {
  assertContainedEntry,
  pruneEmptySubdirs,
  resolveAllowlistedRoot,
  safeRemoveDirIfEmpty,
  safeUnlinkFile,
} from "./path-guard.js";
import { quarantineEntry } from "./quarantine.js";
import { isOsTmpdirRoot, loadActiveRunIds, measureContainedMaxMtimeMs } from "./run-scratch.js";

export const BUILD_SCRATCH_ACTIVE_WRITE_GRACE_MS = 60 * 60 * 1000;

export interface BuildScratchRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
  roots?: string[];
}

interface SweepTiming {
  now: Date;
  cutoffMs: number;
  graceCutoffMs: number;
  graceDays: number;
  dryRun: boolean;
  instanceRoot: string;
}

async function handleLooseFile(
  realRoot: string,
  entryPath: string,
  lstat: Stats,
  timing: SweepTiming,
  report: DiskRetentionPolicyReport,
): Promise<void> {
  if (lstat.mtimeMs > timing.graceCutoffMs) {
    report.skippedProtected += 1;
    return;
  }
  if (lstat.mtimeMs >= timing.cutoffMs) return;
  report.candidateFiles += 1;
  const outcome = await safeUnlinkFile(realRoot, entryPath, timing.dryRun);
  if (!outcome.ok) {
    if (outcome.reason === "permission_denied" || outcome.reason === "busy_or_locked") {
      recordPolicyFsError(report, outcome.errorCode ?? outcome.reason, entryPath);
    }
    report.skippedProtected += 1;
    return;
  }
  if (outcome.deleted) report.deletedFiles += 1;
  report.freedBytes += outcome.bytes;
}

async function sweepManagedRunsDir(
  realRoot: string,
  realRunsDir: string,
  activeRunIds: ReadonlySet<string>,
  timing: SweepTiming,
  report: DiskRetentionPolicyReport,
): Promise<void> {
  const entries = await fs.readdir(realRunsDir, { withFileTypes: true }).catch((err) => {
    recordPolicyFsError(report, err, realRunsDir);
    return [];
  });

  for (const entry of entries) {
    const runDirPath = path.join(realRunsDir, entry.name);
    let check;
    try {
      check = await assertContainedEntry(realRoot, runDirPath);
    } catch (err) {
      recordPolicyFsError(report, err, runDirPath);
      report.skippedProtected += 1;
      continue;
    }
    if (!check.ok) {
      if (check.reason === "symlink" || check.reason === "outside_root") report.skippedProtected += 1;
      continue;
    }
    if (!check.lstat.isDirectory()) {
      if (check.lstat.isFile()) {
        await handleLooseFile(realRoot, runDirPath, check.lstat, timing, report);
      }
      continue;
    }
    if (activeRunIds.has(entry.name)) {
      report.skippedProtected += 1;
      continue;
    }

    const { maxMtimeMs, hadUnreadableSubtree } = await measureContainedMaxMtimeMs(
      realRoot,
      check.realCandidate,
      report,
    );
    if (hadUnreadableSubtree || maxMtimeMs > timing.graceCutoffMs) {
      report.skippedProtected += 1;
      continue;
    }
    if (maxMtimeMs >= timing.cutoffMs) continue;

    const outcome = await quarantineEntry({
      rootDir: realRoot,
      targetPath: runDirPath,
      classId: "build_scratch",
      graceDays: timing.graceDays,
      now: timing.now,
      dryRun: timing.dryRun,
      instanceRoot: timing.instanceRoot,
    });
    if (!outcome.ok) {
      if (outcome.errorCategory === "permission_denied" || outcome.errorCategory === "busy_or_locked") {
        recordPolicyFsError(report, outcome.errorCode ?? outcome.errorCategory, runDirPath);
      } else if (outcome.errorCategory) {
        recordPolicyFsError(report, outcome.reason ?? outcome.errorCategory, runDirPath);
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

async function sweepLooseScratchTree(
  realRoot: string,
  dirPath: string,
  timing: SweepTiming,
  report: DiskRetentionPolicyReport,
): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch((err) => {
    recordPolicyFsError(report, err, dirPath);
    return [];
  });
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name);
    let check;
    try {
      check = await assertContainedEntry(realRoot, entryPath);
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
      await sweepLooseScratchTree(realRoot, check.realCandidate, timing, report);
      continue;
    }
    if (check.lstat.isFile()) {
      await handleLooseFile(realRoot, entryPath, check.lstat, timing, report);
    }
  }
}

export async function runBuildScratchRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: BuildScratchRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionDays = policy.buildScratchRetentionDays.value;
  if (retentionDays <= 0) {
    return {
      policy: "build_scratch", dryRun, skippedReason: "disabled",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, errors: [],
    };
  }

  let activeRunIds: Set<string>;
  try {
    activeRunIds = await loadActiveRunIds(db);
  } catch (err) {
    return {
      policy: "build_scratch", dryRun, skippedReason: "db_guard_failed",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const now = opts?.now ?? new Date();
  const nowMs = now.getTime();
  const timing: SweepTiming = {
    now,
    cutoffMs: nowMs - retentionDays * 86_400_000,
    graceCutoffMs: nowMs - BUILD_SCRATCH_ACTIVE_WRITE_GRACE_MS,
    graceDays: policy.quarantineGraceDays?.value ?? DISK_RETENTION_DEFAULTS.quarantineGraceDays,
    dryRun,
    instanceRoot: resolveEffectiveInstanceRoot({ instanceRoot: opts?.instanceRoot, env: opts?.env }),
  };
  const report: DiskRetentionPolicyReport = {
    policy: "build_scratch", dryRun,
    candidateFiles: 0, deletedFiles: 0, quarantinedFiles: 0,
    freedBytes: 0, skippedProtected: 0, permissionDeniedCount: 0, errors: [],
  };

  const roots = opts?.roots ?? (await resolveArtifactClassRoots(db, "build_scratch", {
    instanceRoot: opts?.instanceRoot,
    env: opts?.env,
  }));
  const visited = new Set<string>();

  for (const rawRoot of roots) {
    if (await isOsTmpdirRoot(rawRoot)) {
      report.errors.push(`Refusing build_scratch retention on os.tmpdir() root: ${path.resolve(rawRoot)}`);
      continue;
    }
    const [rawLstat, parentLstat] = await Promise.all([
      fs.lstat(rawRoot).catch(() => null),
      fs.lstat(path.dirname(rawRoot)).catch(() => null),
    ]);
    if (rawLstat?.isSymbolicLink() || parentLstat?.isSymbolicLink()) {
      report.skippedProtected += 1;
      continue;
    }
    let realRoot: string | null = null;
    try {
      realRoot = await resolveAllowlistedRoot(rawRoot);
    } catch (err) {
      recordPolicyFsError(report, err, rawRoot);
      continue;
    }
    if (!realRoot || visited.has(realRoot)) continue;
    if (await isOsTmpdirRoot(realRoot)) {
      report.errors.push(`Refusing build_scratch retention on os.tmpdir() realpath root: ${realRoot}`);
      continue;
    }
    visited.add(realRoot);

    try {
      const topEntries = await fs.readdir(realRoot, { withFileTypes: true }).catch((err) => {
        recordPolicyFsError(report, err, realRoot!);
        return [];
      });
      for (const entry of topEntries) {
        const entryPath = path.join(realRoot, entry.name);
        let check;
        try {
          check = await assertContainedEntry(realRoot, entryPath);
        } catch (err) {
          recordPolicyFsError(report, err, entryPath);
          report.skippedProtected += 1;
          continue;
        }
        if (!check.ok) {
          if (check.reason === "symlink" || check.reason === "outside_root") report.skippedProtected += 1;
          continue;
        }
        if (entry.name === "runs" && check.lstat.isDirectory()) {
          await sweepManagedRunsDir(realRoot, check.realCandidate, activeRunIds, timing, report);
          continue;
        }
        if (check.lstat.isDirectory()) {
          await sweepLooseScratchTree(realRoot, check.realCandidate, timing, report);
          if (!dryRun) {
            await pruneEmptySubdirs(realRoot, check.realCandidate, false);
            await safeRemoveDirIfEmpty(realRoot, check.realCandidate, false);
          }
          continue;
        }
        if (check.lstat.isFile()) {
          await handleLooseFile(realRoot, entryPath, check.lstat, timing, report);
        }
      }
    } catch (err) {
      recordPolicyFsError(report, err, realRoot);
    }
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
