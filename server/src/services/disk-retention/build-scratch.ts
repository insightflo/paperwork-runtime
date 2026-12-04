import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import type { DiskRetentionPolicyReport, EffectiveDiskRetentionPolicy } from "@paperclipai/shared/types/disk-retention";
import { resolveArtifactClassRoots } from "./artifact-resolver.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, pruneEmptySubdirs, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

export const BUILD_SCRATCH_ACTIVE_WRITE_GRACE_MS = 60 * 60 * 1000;

export interface BuildScratchRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
  roots?: string[];
}

async function isOsTmpdirRoot(candidatePath: string): Promise<boolean> {
  const sysTmpResolved = path.resolve(os.tmpdir());
  const candResolved = path.resolve(candidatePath);
  if (candResolved === sysTmpResolved) return true;
  const [sysTmpReal, candReal] = await Promise.all([
    fs.realpath(sysTmpResolved).catch(() => sysTmpResolved),
    fs.realpath(candResolved).catch(() => null),
  ]);
  return candReal !== null && candReal === sysTmpReal;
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

  const nowMs = (opts?.now ?? new Date()).getTime();
  const cutoffMs = nowMs - retentionDays * 86_400_000;
  const graceCutoffMs = nowMs - BUILD_SCRATCH_ACTIVE_WRITE_GRACE_MS;
  const report: DiskRetentionPolicyReport = {
    policy: "build_scratch", dryRun,
    candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, permissionDeniedCount: 0, errors: [],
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
        if (!check.lstat.isFile()) continue;
        if (check.lstat.mtimeMs > graceCutoffMs) {
          report.skippedProtected += 1;
          continue;
        }
        if (check.lstat.mtimeMs >= cutoffMs) continue;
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
      if (!dryRun) await pruneEmptySubdirs(realRoot, realRoot, false);
    } catch (err) {
      recordPolicyFsError(report, err, realRoot);
    }
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
