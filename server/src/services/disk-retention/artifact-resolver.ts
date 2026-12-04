import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  ARTIFACT_CLASS_BY_ID,
  isRegisteredArtifactClass,
  type ArtifactClassDefinition,
  type ArtifactClassId,
} from "@paperclipai/shared/disk-retention/artifact-registry";
import { resolvePaperworkEnvKey } from "@paperclipai/shared/env-compat";
import type { CompanyDecommissionScopedRootGroup } from "@paperclipai/shared/types/company-decommission";
import { readConfigFile } from "../../config-file.js";
import { resolveHomeAwarePath, resolvePaperclipInstanceId, resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";

const SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;

export class UnregisteredArtifactClassError extends Error {
  readonly classId: string;
  constructor(classId: string) {
    super(`Unregistered artifact class: '${classId}'`);
    this.name = "UnregisteredArtifactClassError";
    this.classId = classId;
  }
}

export function assertRegisteredArtifactClass(classId: string): ArtifactClassDefinition {
  if (!isRegisteredArtifactClass(classId)) throw new UnregisteredArtifactClassError(classId);
  return ARTIFACT_CLASS_BY_ID[classId];
}

function sanitizeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SEGMENT_RE.test(trimmed)) throw new Error(`Invalid ${label} for managed artifact path: '${value}'`);
  return trimmed;
}

export interface ResolveManagedArtifactDirContext {
  instanceRoot?: string;
  companyId?: string;
  agentId?: string;
  env?: NodeJS.ProcessEnv;
}

function expandHome(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return path.resolve(homeDir, value.slice(2));
  return path.resolve(value);
}

export function resolveEffectiveInstanceRoot(ctx?: { instanceRoot?: string; env?: NodeJS.ProcessEnv }): string {
  if (ctx?.instanceRoot) return path.resolve(ctx.instanceRoot);
  const env = ctx?.env ?? process.env;
  const homeDir = path.resolve(env.HOME?.trim() || os.homedir());
  const envHome = resolvePaperworkEnvKey("PAPERWORK_HOME", "PAPERCLIP_HOME", env).value?.trim();
  const instanceId =
    resolvePaperworkEnvKey("PAPERWORK_INSTANCE_ID", "PAPERCLIP_INSTANCE_ID", env).value?.trim() ||
    resolvePaperclipInstanceId();
  return envHome ? path.resolve(expandHome(envHome, homeDir), "instances", instanceId) : resolvePaperclipInstanceRoot();
}

function resolveBackupDir(instanceRoot: string, env: NodeJS.ProcessEnv): string {
  const envDir = resolvePaperworkEnvKey("PAPERWORK_DB_BACKUP_DIR", "PAPERCLIP_DB_BACKUP_DIR", env).value?.trim();
  if (envDir) return resolveHomeAwarePath(envDir);
  const fileDir = readConfigFile()?.database.backup?.dir;
  return fileDir ? resolveHomeAwarePath(fileDir) : path.join(instanceRoot, "data", "backups");
}

function resolveRunLogBaseDir(instanceRoot: string, env: NodeJS.ProcessEnv): string {
  const envDir = env.RUN_LOG_BASE_PATH?.trim();
  return envDir ? path.resolve(envDir) : path.join(instanceRoot, "data", "run-logs");
}

export function resolveManagedArtifactDir(classId: ArtifactClassId, ctx?: ResolveManagedArtifactDirContext): string {
  assertRegisteredArtifactClass(classId);
  const env = ctx?.env ?? process.env;
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: ctx?.instanceRoot, env });
  const companyId = ctx?.companyId ? sanitizeSegment(ctx.companyId, "companyId") : undefined;
  const agentId = ctx?.agentId ? sanitizeSegment(ctx.agentId, "agentId") : undefined;
  const envImg = resolvePaperworkEnvKey("PAPERWORK_IMAGEGEN_CACHE_DIR", "PAPERCLIP_IMAGEGEN_CACHE_DIR", env).value?.trim();

  const map: Record<ArtifactClassId, string> = {
    session_logs: companyId ? path.join(instanceRoot, "companies", companyId, "codex-home", "sessions") : path.join(instanceRoot, "codex-home", "sessions"),
    run_logs: companyId ? path.join(resolveRunLogBaseDir(instanceRoot, env), companyId) : resolveRunLogBaseDir(instanceRoot, env),
    service_log: path.join(instanceRoot, "logs"),
    work_clones: path.join(instanceRoot, "work-clones"),
    produced_work_media: companyId ? path.join(instanceRoot, "data", "storage", companyId) : path.join(instanceRoot, "data", "storage"),
    db_dumps: resolveBackupDir(instanceRoot, env),
    imagegen_cache: companyId
      ? path.join(instanceRoot, "companies", companyId, "cache", "imagegen")
      : envImg ? resolveHomeAwarePath(envImg) : path.join(instanceRoot, "data", "cache", "imagegen"),
    agent_workspaces: agentId ? path.join(instanceRoot, "workspaces", agentId) : path.join(instanceRoot, "workspaces"),
    build_scratch: companyId ? path.join(instanceRoot, "companies", companyId, "scratch") : path.join(instanceRoot, "data", "scratch"),
    company_services: companyId ? path.join(instanceRoot, "companies", companyId, "services") : path.join(instanceRoot, "companies"),
    final_deliverables_and_audit: companyId ? path.join(instanceRoot, "data", "storage", companyId) : path.join(instanceRoot, "data", "audit", "company-decommissions"),
  };
  return map[classId];
}

async function listCompanySubdirs(instanceRoot: string, ...subpath: string[]): Promise<string[]> {
  const companiesDir = path.join(instanceRoot, "companies");
  const entries = await fs.readdir(companiesDir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => path.join(companiesDir, e.name, ...subpath));
}

function dedupeResolved(paths: readonly string[]): string[] {
  return [...new Set(paths.map((p) => path.resolve(p)))];
}

async function queryCompanyWorkProductRoots(db: Db): Promise<string[]> {
  try {
    const rows = extractRows(await db.execute(sql`SELECT work_product_root FROM companies WHERE work_product_root IS NOT NULL`));
    return rows
      .map((r) => (typeof r.work_product_root === "string" ? r.work_product_root.trim() : ""))
      .filter((v) => v.length > 0 && path.isAbsolute(path.resolve(v)));
  } catch {
    return [];
  }
}

export async function resolveArtifactClassRoots(
  db: Db,
  classId: ArtifactClassId,
  opts?: { instanceRoot?: string; env?: NodeJS.ProcessEnv; includeSharedCliSessions?: boolean },
): Promise<string[]> {
  assertRegisteredArtifactClass(classId);
  const env = opts?.env ?? process.env;
  const homeDir = path.resolve(env.HOME?.trim() || os.homedir());
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: opts?.instanceRoot, env });

  switch (classId) {
    case "session_logs": {
      const roots = [
        path.join(instanceRoot, "codex-home", "sessions"),
        ...(await listCompanySubdirs(instanceRoot, "codex-home", "sessions")),
        path.join(homeDir, ".pi", "paperclips"),
      ];
      if (opts?.includeSharedCliSessions) {
        const codexHome = env.CODEX_HOME?.trim() ? expandHome(env.CODEX_HOME.trim(), homeDir) : path.join(homeDir, ".codex");
        const piAgent = env.PI_CODING_AGENT_DIR?.trim() ? expandHome(env.PI_CODING_AGENT_DIR.trim(), homeDir) : path.join(homeDir, ".pi", "agent");
        roots.push(path.join(codexHome, "sessions"), path.join(piAgent, "sessions"));
      }
      return dedupeResolved(roots);
    }
    case "run_logs":
      return dedupeResolved([resolveRunLogBaseDir(instanceRoot, env)]);
    case "service_log":
      return dedupeResolved([path.join(instanceRoot, "logs")]);
    case "work_clones":
      return dedupeResolved([path.join(instanceRoot, "worktrees"), path.join(instanceRoot, "work-clones"), path.join(instanceRoot, "work")]);
    case "produced_work_media":
      return dedupeResolved([path.join(instanceRoot, "data", "storage"), ...(await queryCompanyWorkProductRoots(db))]);
    case "db_dumps":
      return dedupeResolved([resolveBackupDir(instanceRoot, env)]);
    case "imagegen_cache": {
      const envDir = resolvePaperworkEnvKey("PAPERWORK_IMAGEGEN_CACHE_DIR", "PAPERCLIP_IMAGEGEN_CACHE_DIR", env).value?.trim();
      const wpRoots = (await queryCompanyWorkProductRoots(db)).map((r) => path.join(r, "imagegen-cache"));
      return dedupeResolved([
        path.join(instanceRoot, "data", "cache", "imagegen"),
        ...(envDir ? [resolveHomeAwarePath(envDir)] : []),
        ...(await listCompanySubdirs(instanceRoot, "cache", "imagegen")),
        ...wpRoots,
      ]);
    }
    case "agent_workspaces":
      return dedupeResolved([path.join(instanceRoot, "workspaces"), ...(await listCompanySubdirs(instanceRoot, "codex-home"))]);
    case "build_scratch":
      return dedupeResolved([path.join(instanceRoot, "data", "scratch"), ...(await listCompanySubdirs(instanceRoot, "scratch"))]);
    case "company_services":
      return dedupeResolved([...(await listCompanySubdirs(instanceRoot, "services")), ...(await listCompanySubdirs(instanceRoot, "runtime"))]);
    case "final_deliverables_and_audit":
      return dedupeResolved([path.join(instanceRoot, "data", "audit", "company-decommissions")]);
  }
}

export async function resolveCompanyScopedArtifactRoots(
  db: Db,
  companyId: string,
  opts?: { instanceRoot?: string; env?: NodeJS.ProcessEnv },
): Promise<CompanyDecommissionScopedRootGroup[]> {
  const safeId = sanitizeSegment(companyId, "companyId");
  const env = opts?.env ?? process.env;
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: opts?.instanceRoot, env });
  const companyRows = extractRows(await db.execute(sql`SELECT work_product_root FROM companies WHERE id = ${safeId}::uuid LIMIT 1`));
  const workProductRoot = typeof companyRows[0]?.work_product_root === "string" && companyRows[0].work_product_root.trim()
    ? path.resolve(companyRows[0].work_product_root.trim())
    : null;
  const agentRows = extractRows(await db.execute(sql`SELECT id FROM agents WHERE company_id = ${safeId}::uuid`));
  const agentPaths = agentRows
    .map((r) => (typeof r.id === "string" && SEGMENT_RE.test(r.id.trim()) ? path.join(instanceRoot, "workspaces", r.id.trim()) : null))
    .filter((v): v is string => v !== null);
  const wsRows = extractRows(await db.execute(sql`
    SELECT ew.provider_ref, ew.cwd, ew.mode, ew.provider_type, ew.metadata, pw.cwd AS project_cwd
    FROM execution_workspaces ew LEFT JOIN project_workspaces pw ON pw.id = ew.project_workspace_id
    WHERE ew.company_id = ${safeId}::uuid
  `));
  const worktreePaths = wsRows.flatMap((row) => {
    const meta = row.metadata && typeof row.metadata === "object" ? (row.metadata as Record<string, unknown>) : null;
    if (meta?.createdByRuntime !== true || row.provider_type !== "git_worktree" || row.mode !== "isolated_workspace") return [];
    const raw = typeof row.provider_ref === "string" && row.provider_ref.trim() ? row.provider_ref.trim() : typeof row.cwd === "string" ? row.cwd.trim() : "";
    if (!raw) return [];
    const resolved = path.resolve(raw);
    return typeof row.project_cwd === "string" && resolved === path.resolve(row.project_cwd) ? [] : [resolved];
  });

  const group = (classId: ArtifactClassId, paths: string[]): CompanyDecommissionScopedRootGroup => ({
    classId, decommissionAction: ARTIFACT_CLASS_BY_ID[classId].decommissionAction, paths: dedupeResolved(paths),
  });
  return [
    group("company_services", [path.join(instanceRoot, "companies", safeId), path.join(instanceRoot, "skills", safeId), path.join(instanceRoot, "projects", safeId)]),
    group("agent_workspaces", agentPaths),
    group("work_clones", worktreePaths),
    group("imagegen_cache", [path.join(instanceRoot, "companies", safeId, "cache", "imagegen"), ...(workProductRoot ? [path.join(workProductRoot, "imagegen-cache")] : [])]),
    group("build_scratch", [path.join(instanceRoot, "companies", safeId, "scratch")]),
    group("session_logs", [path.join(instanceRoot, "companies", safeId, "codex-home", "sessions")]),
    group("run_logs", [path.join(resolveRunLogBaseDir(instanceRoot, env), safeId)]),
    group("produced_work_media", [path.join(instanceRoot, "data", "storage", safeId), ...(workProductRoot ? [workProductRoot] : [])]),
  ];
}
