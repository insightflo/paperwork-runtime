import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type {
  DiskRetentionPolicyReport,
  EffectiveDiskRetentionPolicy,
} from "@paperclipai/shared/types/disk-retention";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";
import { cleanupExecutionWorkspaceArtifacts } from "../workspace-runtime.js";
import { loadActiveWorkCloneGuards } from "./active-guards.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import {
  assertContainedEntry,
  measureContainedDirectory,
  resolveAllowlistedRoot,
} from "./path-guard.js";

export interface WorkCloneRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  instanceRoot?: string;
  orphanRoots?: string[];
}

interface CandidateExecutionWorkspace {
  id: string;
  projectId: string | null;
  projectWorkspaceId: string | null;
  sourceIssueId: string | null;
  issueStatus: string | null;
  providerType: string;
  providerRef: string | null;
  cwd: string | null;
  branchName: string | null;
  repoUrl: string | null;
  baseRef: string | null;
  metadata: Record<string, unknown> | null;
  projectCwd: string | null;
  projectCleanupCommand: string | null;
  projectMetadata: Record<string, unknown> | null;
  referenceTimeMs: number;
}

function buildWorktreeParentCandidates(row: CandidateExecutionWorkspace, instanceRoot: string): string[] {
  const candidates: string[] = [path.join(instanceRoot, "worktrees")];
  if (row.projectCwd) {
    const projectRoot = path.resolve(row.projectCwd);
    candidates.push(path.join(projectRoot, ".paperclip", "worktrees"));
    candidates.push(path.join(projectRoot, ".paperwork", "worktrees"));
    const configured =
      typeof row.projectMetadata?.worktreeParentDir === "string"
        ? row.projectMetadata.worktreeParentDir.trim()
        : "";
    if (configured) {
      candidates.push(path.resolve(projectRoot, configured));
    }
  }
  return candidates;
}

async function resolveContainedWorktreeParent(
  worktreePath: string,
  row: CandidateExecutionWorkspace,
  instanceRoot: string,
): Promise<{ realParent: string; realWorktree: string } | null> {
  if (row.projectCwd && path.resolve(worktreePath) === path.resolve(row.projectCwd)) {
    return null;
  }
  for (const parent of buildWorktreeParentCandidates(row, instanceRoot)) {
    const realParent = await resolveAllowlistedRoot(parent).catch(() => null);
    if (!realParent) continue;
    const check = await assertContainedEntry(realParent, worktreePath);
    if (check.ok && check.lstat.isDirectory()) {
      return { realParent, realWorktree: check.realCandidate };
    }
  }
  return null;
}

export async function runWorkClonesRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: WorkCloneRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionHours = policy.workCloneRetentionHours.value;
  if (retentionHours <= 0) {
    return {
      policy: "work_clones",
      dryRun,
      skippedReason: "disabled",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [],
    };
  }

  let guards;
  let workspaceRows: CandidateExecutionWorkspace[];
  const trackedCwds = new Set<string>();
  try {
    guards = await loadActiveWorkCloneGuards(db);
    const rawRows = extractRows(await db.execute(sql`
      SELECT ew.id, ew.project_id, ew.project_workspace_id, ew.source_issue_id,
             ew.mode, ew.provider_type, ew.provider_ref, ew.cwd, ew.branch_name,
             ew.repo_url, ew.base_ref, ew.metadata, ew.status,
             COALESCE(ew.closed_at, ew.last_used_at, ew.updated_at) AS reference_at,
             pw.cwd AS project_cwd, pw.cleanup_command AS project_cleanup_command,
             pw.metadata AS project_metadata, i.status AS issue_status
      FROM execution_workspaces ew
      LEFT JOIN project_workspaces pw ON pw.id = ew.project_workspace_id
      LEFT JOIN issues i ON i.id = ew.source_issue_id
      WHERE ew.status <> 'archived'
    `));
    workspaceRows = [];
    for (const row of rawRows) {
      const refPath = typeof row.provider_ref === "string" && row.provider_ref.trim()
        ? row.provider_ref.trim()
        : typeof row.cwd === "string" && row.cwd.trim()
          ? row.cwd.trim()
          : null;
      if (refPath) {
        trackedCwds.add(path.resolve(refPath));
        const realRef = await fs.realpath(refPath).catch(() => null);
        if (realRef) trackedCwds.add(realRef);
      }
      const meta = (row.metadata && typeof row.metadata === "object" ? row.metadata : null) as Record<string, unknown> | null;
      const projectMeta = (row.project_metadata && typeof row.project_metadata === "object"
        ? row.project_metadata
        : null) as Record<string, unknown> | null;
      if (meta?.createdByRuntime !== true || row.provider_type !== "git_worktree" || row.mode !== "isolated_workspace") {
        continue;
      }
      workspaceRows.push({
        id: String(row.id),
        projectId: typeof row.project_id === "string" ? row.project_id : null,
        projectWorkspaceId: typeof row.project_workspace_id === "string" ? row.project_workspace_id : null,
        sourceIssueId: typeof row.source_issue_id === "string" ? row.source_issue_id : null,
        issueStatus: typeof row.issue_status === "string" ? row.issue_status : null,
        providerType: String(row.provider_type),
        providerRef: typeof row.provider_ref === "string" ? row.provider_ref : null,
        cwd: typeof row.cwd === "string" ? row.cwd : null,
        branchName: typeof row.branch_name === "string" ? row.branch_name : null,
        repoUrl: typeof row.repo_url === "string" ? row.repo_url : null,
        baseRef: typeof row.base_ref === "string" ? row.base_ref : null,
        metadata: meta,
        projectCwd: typeof row.project_cwd === "string" ? row.project_cwd : null,
        projectCleanupCommand: typeof row.project_cleanup_command === "string" ? row.project_cleanup_command : null,
        projectMetadata: projectMeta,
        referenceTimeMs: row.reference_at ? new Date(String(row.reference_at)).getTime() : 0,
      });
    }
  } catch (err) {
    return {
      policy: "work_clones",
      dryRun,
      skippedReason: "db_guard_failed",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const now = opts?.now ?? new Date();
  const cutoffMs = now.getTime() - retentionHours * 60 * 60 * 1000;
  const instanceRoot = opts?.instanceRoot ? path.resolve(opts.instanceRoot) : resolvePaperclipInstanceRoot();
  const report: DiskRetentionPolicyReport = {
    policy: "work_clones",
    dryRun,
    candidateFiles: 0,
    deletedFiles: 0,
    freedBytes: 0,
    skippedProtected: 0,
    permissionDeniedCount: 0,
    errors: [],
  };

  for (const row of workspaceRows) {
    if (row.referenceTimeMs >= cutoffMs) continue;
    const worktreePath = row.providerRef ?? row.cwd;
    const isProtected =
      guards.activeWorkspaceIds.has(row.id) ||
      (row.sourceIssueId !== null && guards.activeIssueIds.has(row.sourceIssueId)) ||
      (row.issueStatus !== null && row.issueStatus !== "done" && row.issueStatus !== "cancelled") ||
      (worktreePath !== null && guards.activeCwds.has(path.resolve(worktreePath)));
    if (isProtected || !worktreePath) {
      report.skippedProtected += 1;
      continue;
    }
    const contained = await resolveContainedWorktreeParent(worktreePath, row, instanceRoot);
    if (!contained) {
      report.skippedProtected += 1;
      continue;
    }
    const measured = await measureContainedDirectory(contained.realParent, contained.realWorktree);
    report.candidateFiles += measured.files;
    report.freedBytes += measured.bytes;
    if (!dryRun) {
      try {
        await cleanupExecutionWorkspaceArtifacts({
          workspace: {
            id: row.id,
            cwd: row.cwd,
            providerType: row.providerType,
            providerRef: row.providerRef,
            branchName: row.branchName,
            repoUrl: row.repoUrl,
            baseRef: row.baseRef,
            projectId: row.projectId,
            projectWorkspaceId: row.projectWorkspaceId,
            sourceIssueId: row.sourceIssueId,
            metadata: row.metadata,
          },
          projectWorkspace: row.projectCwd
            ? { cwd: row.projectCwd, cleanupCommand: row.projectCleanupCommand }
            : null,
        });
        await db.execute(sql`
          UPDATE execution_workspaces
          SET status = 'archived',
              closed_at = COALESCE(closed_at, ${now.toISOString()}::timestamptz),
              cleanup_reason = 'disk_retention_work_clone',
              updated_at = ${now.toISOString()}::timestamptz
          WHERE id = ${row.id}::uuid
        `);
        report.deletedFiles += measured.files;
      } catch (err) {
        recordPolicyFsError(report, err, worktreePath);
      }
    }
  }

  const orphanRoots = opts?.orphanRoots ?? [
    path.join(instanceRoot, "work-clones"),
    path.join(instanceRoot, "work"),
  ];
  for (const rawRoot of orphanRoots) {
    const realRoot = await resolveAllowlistedRoot(rawRoot).catch(() => null);
    if (!realRoot) continue;
    const entries = await fs.readdir(realRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const candidatePath = path.join(realRoot, entry.name);
      const check = await assertContainedEntry(realRoot, candidatePath).catch((err) => {
        recordPolicyFsError(report, err, candidatePath);
        return null;
      });
      if (!check || !check.ok) {
        if (check && (check.reason === "symlink" || check.reason === "outside_root")) report.skippedProtected += 1;
        continue;
      }
      if (!check.lstat.isDirectory() || check.lstat.mtimeMs >= cutoffMs) continue;
      if (guards.activeCwds.has(check.realCandidate) || trackedCwds.has(check.realCandidate)) {
        report.skippedProtected += 1;
        continue;
      }
      const measured = await measureContainedDirectory(realRoot, check.realCandidate);
      report.candidateFiles += measured.files;
      report.freedBytes += measured.bytes;
      if (!dryRun) {
        try {
          await fs.rm(check.realCandidate, { recursive: true, force: false });
          report.deletedFiles += measured.files;
        } catch (err) {
          recordPolicyFsError(report, err, candidatePath);
        }
      }
    }
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
