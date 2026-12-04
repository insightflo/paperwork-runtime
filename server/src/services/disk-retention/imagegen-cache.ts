import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { DiskRetentionPolicyReport, EffectiveDiskRetentionPolicy } from "@paperclipai/shared/types/disk-retention";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";
import { resolveArtifactClassRoots } from "./artifact-resolver.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, pruneEmptySubdirs, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

export interface ImagegenCacheRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
  roots?: string[];
}

async function loadImagegenGuards(db: Db): Promise<{ protectedProductPaths: Set<string>; activeRunIds: Set<string> }> {
  const protectedProductPaths = new Set<string>();
  const activeRunIds = new Set<string>();

  for (const row of extractRows(await db.execute(sql`
    SELECT wp.metadata->>'path' AS p1, wp.metadata->>'artifactPath' AS p2, wp.metadata->>'filePath' AS p3
    FROM issue_work_products wp WHERE wp.is_primary = true
  `))) {
    for (const raw of [row.p1, row.p2, row.p3]) {
      if (typeof raw === "string" && raw.trim()) {
        const resolved = path.resolve(raw.trim());
        protectedProductPaths.add(resolved);
        const real = await fs.realpath(resolved).catch(() => null);
        if (real) protectedProductPaths.add(real);
      }
    }
  }
  for (const row of extractRows(await db.execute(sql`
    SELECT id, context_snapshot->>'workflowRunId' AS wfid FROM heartbeat_runs
    WHERE status IN ('queued', 'running') OR (finalization_version > 0 AND settled_at IS NULL)
  `))) {
    if (typeof row.id === "string" && row.id.trim()) activeRunIds.add(row.id.trim());
    if (typeof row.wfid === "string" && row.wfid.trim()) activeRunIds.add(row.wfid.trim());
  }
  for (const row of extractRows(await db.execute(sql`
    SELECT id FROM workflow_runs WHERE status NOT IN ('completed', 'failed', 'cancelled')
  `))) {
    if (typeof row.id === "string" && row.id.trim()) activeRunIds.add(row.id.trim());
  }
  return { protectedProductPaths, activeRunIds };
}

export async function runImagegenCacheRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: ImagegenCacheRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionHours = policy.imagegenCacheRetentionHours.value;
  if (retentionHours <= 0) {
    return { policy: "imagegen_cache", dryRun, skippedReason: "disabled", candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, errors: [] };
  }

  let guards;
  try {
    guards = await loadImagegenGuards(db);
  } catch (err) {
    return {
      policy: "imagegen_cache", dryRun, skippedReason: "db_guard_failed",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const report: DiskRetentionPolicyReport = {
    policy: "imagegen_cache", dryRun, candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, permissionDeniedCount: 0, errors: [],
  };
  const cutoffMs = (opts?.now ?? new Date()).getTime() - retentionHours * 3600_000;
  const roots = opts?.roots ?? (await resolveArtifactClassRoots(db, "imagegen_cache", { instanceRoot: opts?.instanceRoot, env: opts?.env }));
  const visited = new Set<string>();

  for (const rawRoot of roots) {
    let realRoot: string | null = null;
    try {
      realRoot = await resolveAllowlistedRoot(rawRoot);
    } catch (err) {
      recordPolicyFsError(report, err, rawRoot);
      continue;
    }
    if (!realRoot || visited.has(realRoot)) continue;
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
          if (guards.activeRunIds.has(entry.name)) {
            report.skippedProtected += 1;
            continue;
          }
          await walk(check.realCandidate);
          continue;
        }
        if (!check.lstat.isFile()) continue;
        const segments = path.relative(realRoot!, check.realCandidate).split(path.sep).filter(Boolean);
        if (
          guards.protectedProductPaths.has(path.resolve(entryPath)) ||
          guards.protectedProductPaths.has(check.realCandidate) ||
          segments.some((s) => guards.activeRunIds.has(s))
        ) {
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
