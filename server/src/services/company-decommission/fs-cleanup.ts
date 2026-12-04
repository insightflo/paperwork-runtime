import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { CompanyDecommissionMode } from "@paperclipai/shared/types/company-decommission";
import { resolveCompanyScopedArtifactRoots, resolveEffectiveInstanceRoot, resolveManagedArtifactDir } from "../disk-retention/artifact-resolver.js";
import { assertContainedEntry, resolveAllowlistedRoot, safeRemoveDirIfEmpty, safeUnlinkFile } from "../disk-retention/path-guard.js";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";

export interface CleanupCompanyFilesOptions {
  mode: CompanyDecommissionMode;
  dryRun: boolean;
  instanceRoot?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CleanupCompanyFilesResult {
  deletedPaths: string[];
  freedBytes: number;
  skippedExternalPaths: string[];
  permissionDeniedPaths: string[];
  residualPaths: string[];
  preservedConfigPaths: string[];
}

const ARCHIVE_PRESERVED_FILES = new Set([
  "content.json", "provenance.json", "sources.json", "citations.json", "references.json",
  "manifest.json", "metadata.json", "plan.json", "judgment-result.json", "html-preflight-result.json", "imagegen_result.json",
]);
const ARCHIVE_PRESERVED_DIRS = new Set(["plan-qa", "sources", "source", "citations", "references", "final", "deliverables", "published"]);
const ARCHIVE_PRESERVED_EXTS = new Set([".json", ".jsonl", ".md", ".markdown", ".html", ".htm", ".txt", ".csv", ".tsv", ".xml", ".yaml", ".yml", ".pdf", ".docx", ".pptx", ".xlsx", ".svg"]);
const CODEX_CONFIG_FILES = ["config.toml", "plugins-manifest.json"] as const;

const isInside = (candidate: string, parent: string) => {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};
const isSameOrInside = (candidate: string, parent: string) => {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

async function preserveCodexHomeConfigs(companyId: string, instanceRoot: string, env: NodeJS.ProcessEnv | undefined, dryRun: boolean): Promise<string[]> {
  const codexHomeDir = path.join(instanceRoot, "companies", companyId, "codex-home");
  const lst = await fs.lstat(codexHomeDir).catch(() => null);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return [];
  const realCodexHome = await resolveAllowlistedRoot(codexHomeDir).catch(() => null);
  if (!realCodexHome) return [];
  const snapshotDir = path.join(resolveManagedArtifactDir("final_deliverables_and_audit", { instanceRoot, env }), `${companyId}-config`);
  const preserved: string[] = [];
  for (const filename of CODEX_CONFIG_FILES) {
    const check = await assertContainedEntry(realCodexHome, path.join(realCodexHome, filename));
    if (!check.ok || !check.lstat.isFile()) continue;
    const dest = path.join(snapshotDir, filename);
    if (!dryRun) {
      await fs.mkdir(snapshotDir, { recursive: true });
      const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
      await fs.writeFile(tmp, await fs.readFile(check.realCandidate));
      await fs.rename(tmp, dest);
    }
    preserved.push(dest);
  }
  return preserved;
}

async function collectResolvedPaths(db: Db, query: ReturnType<typeof sql>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const row of extractRows(await db.execute(query))) {
    for (const val of Object.values(row)) {
      if (typeof val === "string" && val.trim()) {
        const resolved = path.resolve(val.trim());
        out.add(resolved);
        const real = await fs.realpath(resolved).catch(() => null);
        if (real) out.add(real);
      }
    }
  }
  return out;
}

async function loadCompanyContext(db: Db, companyId: string, workProductRoot: string | null) {
  const projectCwds = await collectResolvedPaths(db, sql`SELECT cwd FROM project_workspaces WHERE cwd IS NOT NULL`);
  const registeredPaths = await collectResolvedPaths(db, sql`
    SELECT wp.metadata->>'path' AS p1, wp.metadata->>'artifactPath' AS p2, wp.metadata->>'filePath' AS p3
    FROM issue_work_products wp JOIN issues i ON i.id = wp.issue_id WHERE i.company_id = ${companyId}::uuid
  `);
  let sharedWorkProductRoot = false;
  if (workProductRoot) {
    const resolvedWp = path.resolve(workProductRoot);
    const otherRows = extractRows(await db.execute(sql`SELECT work_product_root FROM companies WHERE id <> ${companyId}::uuid AND work_product_root IS NOT NULL`));
    sharedWorkProductRoot = otherRows.some((r) => typeof r.work_product_root === "string" && isSameOrInside(resolvedWp, r.work_product_root));
  }
  return { projectCwds, sharedWorkProductRoot, registeredPaths };
}

async function purgeDirectoryTree(
  dirPath: string,
  opts: {
    dryRun: boolean;
    deletedPaths: string[];
    permissionDeniedPaths: string[];
    skippedExternalPaths: string[];
    shouldDeleteFile?: (realFile: string, relParts: string[]) => boolean;
    removeRootIfEmpty: boolean;
  },
): Promise<number> {
  const lst = await fs.lstat(dirPath).catch(() => null);
  if (!lst) return 0;
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    opts.skippedExternalPaths.push(dirPath);
    return 0;
  }
  const realRoot = await resolveAllowlistedRoot(dirPath).catch(() => null);
  if (!realRoot) {
    opts.skippedExternalPaths.push(dirPath);
    return 0;
  }
  let freed = 0;
  let kept = false;
  const walk = async (cur: string, relParts: string[]): Promise<void> => {
    const entries = await fs.readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const childPath = path.join(cur, entry.name);
      const check = await assertContainedEntry(realRoot, childPath);
      if (!check.ok) {
        if (check.reason === "symlink" || check.reason === "outside_root") {
          opts.skippedExternalPaths.push(childPath);
          kept = true;
        }
        continue;
      }
      const nextRel = [...relParts, entry.name];
      if (check.lstat.isDirectory()) {
        await walk(check.realCandidate, nextRel);
        if (!opts.dryRun) await safeRemoveDirIfEmpty(realRoot, check.realCandidate, false);
      } else if (check.lstat.isFile()) {
        if (opts.shouldDeleteFile && !opts.shouldDeleteFile(check.realCandidate, nextRel)) {
          kept = true;
          continue;
        }
        const res = await safeUnlinkFile(realRoot, check.realCandidate, opts.dryRun);
        if (res.ok) {
          freed += res.bytes;
          opts.deletedPaths.push(check.realCandidate);
        } else if (res.reason === "permission_denied") {
          opts.permissionDeniedPaths.push(check.realCandidate);
          kept = true;
        } else if (res.reason !== "missing") {
          kept = true;
        }
      }
    }
  };
  await walk(realRoot, []);
  if (opts.removeRootIfEmpty && !kept) {
    if (opts.dryRun) {
      opts.deletedPaths.push(realRoot);
    } else if ((await fs.readdir(realRoot).catch(() => ["x"])).length === 0) {
      const rmErr = await fs.rmdir(realRoot).then(() => null, (err: NodeJS.ErrnoException) => err);
      if (!rmErr) opts.deletedPaths.push(realRoot);
      else if (rmErr.code === "EACCES" || rmErr.code === "EPERM") opts.permissionDeniedPaths.push(realRoot);
    }
  }
  return freed;
}

function shouldDeleteArchiveWorkFile(realFile: string, relParts: string[], registeredPaths: Set<string>): boolean {
  if (registeredPaths.has(path.resolve(realFile))) return false;
  const base = path.basename(realFile).toLowerCase();
  if (ARCHIVE_PRESERVED_FILES.has(base) || ARCHIVE_PRESERVED_EXTS.has(path.extname(base))) return false;
  const lower = relParts.map((p) => p.toLowerCase());
  if (lower.some((p) => ARCHIVE_PRESERVED_DIRS.has(p))) return false;
  return lower.includes("imagegen-cache") || lower.includes("attempts") || lower.includes("scratch");
}

export async function cleanupCompanyFiles(db: Db, companyId: string, opts: CleanupCompanyFilesOptions): Promise<CleanupCompanyFilesResult> {
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: opts.instanceRoot, env: opts.env });
  const realInst = (await fs.realpath(instanceRoot).catch(() => null)) ?? path.resolve(instanceRoot);
  const groups = await resolveCompanyScopedArtifactRoots(db, companyId, { instanceRoot, env: opts.env });
  const preservedConfigPaths = await preserveCodexHomeConfigs(companyId, instanceRoot, opts.env, opts.dryRun);
  const storageRoot = path.resolve(path.join(instanceRoot, "data", "storage", companyId));
  const workProductRoot = groups.find((g) => g.classId === "produced_work_media")?.paths.find((p) => path.resolve(p) !== storageRoot) ?? null;
  const ctx = await loadCompanyContext(db, companyId, workProductRoot);

  const deletedPaths: string[] = [];
  const skippedExternalPaths: string[] = [];
  const permissionDeniedPaths: string[] = [];
  const ownedInstanceDirs: string[] = [];
  let freedBytes = 0;
  const purgeOwned = async (dir: string, trackResidual = true, shouldDeleteFile?: (f: string, rel: string[]) => boolean) => {
    if (trackResidual) ownedInstanceDirs.push(dir);
    freedBytes += await purgeDirectoryTree(dir, {
      dryRun: opts.dryRun, deletedPaths, permissionDeniedPaths, skippedExternalPaths,
      removeRootIfEmpty: !shouldDeleteFile, shouldDeleteFile,
    });
  };

  for (const group of groups) {
    if (group.classId === "imagegen_cache" || group.classId === "build_scratch" || group.classId === "session_logs") continue;
    for (const target of group.paths) {
      const resolved = path.resolve(target);
      if (group.classId === "work_clones" && (ctx.projectCwds.has(resolved) || (!isInside(resolved, realInst) && !isInside(resolved, instanceRoot)))) {
        if (await fs.lstat(resolved).catch(() => null)) skippedExternalPaths.push(resolved);
        continue;
      }
      if (group.classId === "run_logs") {
        if (opts.mode === "purge") await purgeOwned(resolved);
        continue;
      }
      if (group.classId === "produced_work_media") {
        if (resolved === storageRoot) {
          if (opts.mode === "purge") await purgeOwned(resolved);
          continue;
        }
        if (ctx.sharedWorkProductRoot || ctx.projectCwds.has(resolved)) {
          skippedExternalPaths.push(resolved);
        } else if (opts.mode === "purge") {
          await purgeOwned(resolved);
        } else {
          await purgeOwned(resolved, false, (f, rel) => shouldDeleteArchiveWorkFile(f, rel, ctx.registeredPaths));
        }
        continue;
      }
      await purgeOwned(resolved);
    }
  }

  const residualPaths: string[] = [];
  if (!opts.dryRun) {
    for (const dirPath of new Set(ownedInstanceDirs)) {
      if (await fs.lstat(dirPath).catch(() => null)) residualPaths.push(dirPath);
    }
  }
  return {
    deletedPaths: [...new Set(deletedPaths)],
    freedBytes,
    skippedExternalPaths: [...new Set(skippedExternalPaths)],
    permissionDeniedPaths: [...new Set(permissionDeniedPaths)],
    residualPaths,
    preservedConfigPaths,
  };
}
