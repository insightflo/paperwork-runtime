import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { DiskRetentionPolicyReport, EffectiveDiskRetentionPolicy } from "@paperclipai/shared/types/disk-retention";
import { DISK_RETENTION_DEFAULTS } from "@paperclipai/shared/validators/disk-retention";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";
import { resolveEffectiveInstanceRoot } from "./artifact-resolver.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, resolveAllowlistedRoot } from "./path-guard.js";
import { preserveCompanyCodexConfigSnapshot, quarantineEntry } from "./quarantine.js";

export interface AgentWorkspaceRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
}

interface AgentWorkspaceGuards {
  companyStatusById: Map<string, string>;
  agentById: Map<string, { companyId: string; status: string }>;
  activeAgentIds: Set<string>;
  activeCompanyIds: Set<string>;
  runningServiceCompanyIds: Set<string>;
  protectedCwds: Set<string>;
}

async function addRealAndResolved(target: Set<string>, rawPath: unknown): Promise<void> {
  if (typeof rawPath !== "string" || !rawPath.trim()) return;
  const resolved = path.resolve(rawPath.trim());
  target.add(resolved);
  const real = await fs.realpath(resolved).catch(() => null);
  if (real) target.add(real);
}

async function loadAgentWorkspaceGuards(db: Db): Promise<AgentWorkspaceGuards> {
  const companyStatusById = new Map<string, string>();
  const agentById = new Map<string, { companyId: string; status: string }>();
  const activeAgentIds = new Set<string>();
  const activeCompanyIds = new Set<string>();
  const runningServiceCompanyIds = new Set<string>();
  const protectedCwds = new Set<string>();

  for (const row of extractRows(await db.execute(sql`SELECT id, status FROM companies`))) {
    if (typeof row.id === "string" && typeof row.status === "string") companyStatusById.set(row.id, row.status);
  }
  for (const row of extractRows(await db.execute(sql`SELECT id, company_id, status FROM agents`))) {
    if (typeof row.id === "string" && typeof row.company_id === "string") {
      agentById.set(row.id, { companyId: row.company_id, status: String(row.status ?? "") });
    }
  }
  for (const row of extractRows(await db.execute(sql`
    SELECT agent_id, company_id FROM heartbeat_runs
    WHERE status IN ('queued', 'running') OR (finalization_version > 0 AND settled_at IS NULL)
  `))) {
    if (typeof row.agent_id === "string" && row.agent_id.trim()) activeAgentIds.add(row.agent_id.trim());
    if (typeof row.company_id === "string" && row.company_id.trim()) activeCompanyIds.add(row.company_id.trim());
  }
  for (const row of extractRows(await db.execute(sql`
    SELECT company_id, cwd FROM workspace_runtime_services WHERE status IN ('starting', 'running')
  `))) {
    if (typeof row.company_id === "string" && row.company_id.trim()) runningServiceCompanyIds.add(row.company_id.trim());
    await addRealAndResolved(protectedCwds, row.cwd);
  }
  for (const row of extractRows(await db.execute(sql`SELECT cwd FROM project_workspaces WHERE cwd IS NOT NULL`))) {
    await addRealAndResolved(protectedCwds, row.cwd);
  }
  return { companyStatusById, agentById, activeAgentIds, activeCompanyIds, runningServiceCompanyIds, protectedCwds };
}

function isCompanyProtected(companyId: string | undefined, guards: AgentWorkspaceGuards): boolean {
  if (!companyId) return false;
  if (guards.activeCompanyIds.has(companyId) || guards.runningServiceCompanyIds.has(companyId)) return true;
  const status = guards.companyStatusById.get(companyId);
  return status === "active" || status === "paused";
}

export async function runAgentWorkspacesRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: AgentWorkspaceRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionDays = policy.agentWorkspaceRetentionDays.value;
  if (retentionDays <= 0) {
    return { policy: "agent_workspaces", dryRun, skippedReason: "disabled", candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, errors: [] };
  }

  let guards: AgentWorkspaceGuards;
  try {
    guards = await loadAgentWorkspaceGuards(db);
  } catch (err) {
    return {
      policy: "agent_workspaces", dryRun, skippedReason: "db_guard_failed",
      candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const now = opts?.now ?? new Date();
  const cutoffMs = now.getTime() - retentionDays * 86_400_000;
  const graceDays = policy.quarantineGraceDays?.value ?? DISK_RETENTION_DEFAULTS.quarantineGraceDays;
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: opts?.instanceRoot, env: opts?.env });
  const report: DiskRetentionPolicyReport = {
    policy: "agent_workspaces", dryRun, candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0,
    quarantinedFiles: 0, permissionDeniedCount: 0, errors: [],
  };

  const handleCandidateDir = async (
    realRoot: string, targetPath: string, realTarget: string, mtimeMs: number, isProtected: boolean, codexCompanyId?: string,
  ): Promise<void> => {
    if (guards.protectedCwds.has(path.resolve(targetPath)) || guards.protectedCwds.has(realTarget) || isProtected) {
      report.skippedProtected += 1;
      return;
    }
    if (mtimeMs >= cutoffMs) return;
    if (codexCompanyId) {
      try {
        await preserveCompanyCodexConfigSnapshot({ instanceRoot, companyId: codexCompanyId, codexHomeDir: realTarget, dryRun });
      } catch (err) {
        recordPolicyFsError(report, err, realTarget);
        report.skippedProtected += 1;
        return;
      }
    }
    const outcome = await quarantineEntry({ rootDir: realRoot, targetPath, classId: "agent_workspaces", graceDays, now, dryRun, instanceRoot });
    if (!outcome.ok) {
      if (outcome.errorCategory === "permission_denied" || outcome.errorCategory === "busy_or_locked") {
        recordPolicyFsError(report, outcome.errorCode ?? outcome.errorCategory, targetPath);
      } else if (outcome.errorCategory) {
        recordPolicyFsError(report, outcome.reason ?? outcome.errorCategory, targetPath);
      }
      report.skippedProtected += 1;
      return;
    }
    report.candidateFiles += outcome.files;
    report.freedBytes += outcome.bytes;
    if (outcome.quarantined) report.quarantinedFiles = (report.quarantinedFiles ?? 0) + outcome.files;
    if (outcome.deleted) report.deletedFiles += outcome.files;
  };

  const workspacesRoot = path.join(instanceRoot, "workspaces");
  const realWsRoot = await resolveAllowlistedRoot(workspacesRoot).catch((err) => {
    recordPolicyFsError(report, err, workspacesRoot);
    return null;
  });
  if (realWsRoot) {
    for (const entry of await fs.readdir(realWsRoot, { withFileTypes: true }).catch(() => [])) {
      const entryPath = path.join(realWsRoot, entry.name);
      const check = await assertContainedEntry(realWsRoot, entryPath).catch((err) => {
        recordPolicyFsError(report, err, entryPath);
        return null;
      });
      if (!check || !check.ok) {
        if (check && (check.reason === "symlink" || check.reason === "outside_root")) report.skippedProtected += 1;
        continue;
      }
      if (!check.lstat.isDirectory()) continue;
      const agent = guards.agentById.get(entry.name);
      const protectedAgent = guards.activeAgentIds.has(entry.name) || (agent !== undefined && isCompanyProtected(agent.companyId, guards));
      await handleCandidateDir(realWsRoot, entryPath, check.realCandidate, check.lstat.mtimeMs, protectedAgent);
    }
  }

  const realCompaniesRoot = await resolveAllowlistedRoot(path.join(instanceRoot, "companies")).catch(() => null);
  if (realCompaniesRoot) {
    for (const companyEntry of await fs.readdir(realCompaniesRoot, { withFileTypes: true }).catch(() => [])) {
      const companyCheck = await assertContainedEntry(realCompaniesRoot, path.join(realCompaniesRoot, companyEntry.name)).catch(() => null);
      if (!companyCheck?.ok || !companyCheck.lstat.isDirectory()) continue;
      const codexPath = path.join(companyCheck.realCandidate, "codex-home");
      const codexCheck = await assertContainedEntry(realCompaniesRoot, codexPath).catch(() => null);
      if (!codexCheck?.ok || !codexCheck.lstat.isDirectory()) continue;
      await handleCandidateDir(realCompaniesRoot, codexPath, codexCheck.realCandidate, codexCheck.lstat.mtimeMs, isCompanyProtected(companyEntry.name, guards), companyEntry.name);
    }
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
