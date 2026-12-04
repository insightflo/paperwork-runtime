import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ArtifactClassId } from "@paperclipai/shared/disk-retention/artifact-registry";
import type { DiskRetentionErrorCategory } from "@paperclipai/shared/types/disk-retention";
import { assertRegisteredArtifactClass, resolveEffectiveInstanceRoot } from "./artifact-resolver.js";
import { classifyFsError } from "./error-telemetry.js";
import { assertContainedEntry, measureContainedDirectory, pruneEmptySubdirs, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

const SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;
const META_SUFFIX = ".quarantine.json";

export interface QuarantineMetadata {
  schemaVersion: 1;
  originalPath: string;
  classId: ArtifactClassId;
  quarantinedAt: string;
  expiresAt: string;
  entryType: "file" | "directory";
  files: number;
  bytes: number;
}

export interface QuarantineEntryOutcome {
  ok: boolean;
  quarantined: boolean;
  deleted: boolean;
  files: number;
  bytes: number;
  quarantinePath?: string;
  reason?: string;
  errorCode?: string;
  errorCategory?: DiskRetentionErrorCategory;
}

export interface PurgeQuarantineReport {
  candidateFiles: number;
  deletedFiles: number;
  freedBytes: number;
  skippedProtected: number;
  permissionDeniedPaths: string[];
  errors: Array<{ path: string; err: unknown }>;
}

const sanitizeStem = (name: string) =>
  name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "entry";

async function writeAtomicFile(destPath: string, data: string | Buffer): Promise<void> {
  const tmpPath = `${destPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmpPath, data);
  await fs.rename(tmpPath, destPath);
}

async function moveWithExdevFallback(srcPath: string, destPath: string, isDir: boolean): Promise<void> {
  try {
    await fs.rename(srcPath, destPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "EXDEV") throw err;
    if (isDir) {
      await fs.cp(srcPath, destPath, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      await fs.rm(srcPath, { recursive: true, force: false });
    } else {
      await fs.copyFile(srcPath, destPath);
      await fs.unlink(srcPath);
    }
  }
}

function failOutcome(err: unknown): QuarantineEntryOutcome {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const errorCategory = classifyFsError(err);
  const reason = errorCategory === "unknown" ? (err instanceof Error ? err.message : String(err)) : errorCategory;
  return { ok: false, quarantined: false, deleted: false, files: 0, bytes: 0, reason, ...(code ? { errorCode: code } : {}), errorCategory };
}

export async function quarantineEntry(input: {
  rootDir: string;
  targetPath: string;
  classId: ArtifactClassId;
  graceDays: number;
  now?: Date;
  dryRun: boolean;
  instanceRoot?: string;
}): Promise<QuarantineEntryOutcome> {
  assertRegisteredArtifactClass(input.classId);
  const realRoot = await resolveAllowlistedRoot(input.rootDir);
  if (!realRoot) return { ok: false, quarantined: false, deleted: false, files: 0, bytes: 0, reason: "missing_root" };

  let check;
  try {
    check = await assertContainedEntry(realRoot, input.targetPath);
  } catch (err) {
    return failOutcome(err);
  }
  if (!check.ok) return { ok: false, quarantined: false, deleted: false, files: 0, bytes: 0, reason: check.reason };
  const isDir = check.lstat.isDirectory();
  if (!isDir && !check.lstat.isFile()) {
    return { ok: false, quarantined: false, deleted: false, files: 0, bytes: 0, reason: "unsupported_entry_type" };
  }
  const measured = isDir ? await measureContainedDirectory(realRoot, check.realCandidate) : { files: 1, bytes: check.lstat.size };

  if (input.graceDays <= 0) {
    if (input.dryRun) return { ok: true, quarantined: false, deleted: false, files: measured.files, bytes: measured.bytes };
    if (!isDir) {
      const res = await safeUnlinkFile(realRoot, input.targetPath, false);
      return {
        ok: res.ok, quarantined: false, deleted: res.deleted, files: res.deleted ? 1 : 0, bytes: res.bytes,
        ...(res.reason ? { reason: res.reason, errorCategory: classifyFsError(res.reason) } : {}),
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      };
    }
    try {
      await fs.rm(check.realCandidate, { recursive: true, force: false });
      return { ok: true, quarantined: false, deleted: true, files: measured.files, bytes: measured.bytes };
    } catch (err) {
      return failOutcome(err);
    }
  }

  const nowDate = input.now ?? new Date();
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: input.instanceRoot });
  const shortHash = createHash("sha256").update(`${check.realCandidate}:${nowDate.getTime()}:${randomUUID()}`).digest("hex").slice(0, 8);
  const destDir = path.join(instanceRoot, "data", "quarantine", nowDate.toISOString().slice(0, 10), input.classId);
  const destPath = path.join(destDir, `${sanitizeStem(path.basename(check.realCandidate))}-${shortHash}`);
  if (input.dryRun) {
    return { ok: true, quarantined: false, deleted: false, files: measured.files, bytes: measured.bytes, quarantinePath: destPath };
  }

  const meta: QuarantineMetadata = {
    schemaVersion: 1,
    originalPath: check.realCandidate,
    classId: input.classId,
    quarantinedAt: nowDate.toISOString(),
    expiresAt: new Date(nowDate.getTime() + input.graceDays * 86_400_000).toISOString(),
    entryType: isDir ? "directory" : "file",
    files: measured.files,
    bytes: measured.bytes,
  };
  try {
    await fs.mkdir(destDir, { recursive: true });
    await moveWithExdevFallback(check.realCandidate, destPath, isDir);
    await writeAtomicFile(`${destPath}${META_SUFFIX}`, JSON.stringify(meta, null, 2));
    return { ok: true, quarantined: true, deleted: false, files: measured.files, bytes: measured.bytes, quarantinePath: destPath };
  } catch (err) {
    return failOutcome(err);
  }
}

async function readValidQuarantineMeta(metaPath: string): Promise<QuarantineMetadata | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(metaPath, "utf8")) as Partial<QuarantineMetadata> | null;
    if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 1) return null;
    if (typeof parsed.originalPath !== "string" || typeof parsed.expiresAt !== "string" || Number.isNaN(Date.parse(parsed.expiresAt))) return null;
    return parsed as QuarantineMetadata;
  } catch {
    return null;
  }
}

export async function purgeExpiredQuarantine(input: {
  instanceRoot?: string;
  now?: Date;
  dryRun: boolean;
}): Promise<PurgeQuarantineReport> {
  const report: PurgeQuarantineReport = { candidateFiles: 0, deletedFiles: 0, freedBytes: 0, skippedProtected: 0, permissionDeniedPaths: [], errors: [] };
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: input.instanceRoot });
  const realRoot = await resolveAllowlistedRoot(path.join(instanceRoot, "data", "quarantine")).catch(() => null);
  if (!realRoot) return report;

  const nowMs = (input.now ?? new Date()).getTime();
  for (const dateEntry of await fs.readdir(realRoot, { withFileTypes: true }).catch(() => [])) {
    const dateCheck = await assertContainedEntry(realRoot, path.join(realRoot, dateEntry.name)).catch(() => null);
    if (!dateCheck?.ok || !dateCheck.lstat.isDirectory()) continue;
    for (const classEntry of await fs.readdir(dateCheck.realCandidate, { withFileTypes: true }).catch(() => [])) {
      const classCheck = await assertContainedEntry(realRoot, path.join(dateCheck.realCandidate, classEntry.name)).catch(() => null);
      if (!classCheck?.ok || !classCheck.lstat.isDirectory()) continue;
      for (const item of await fs.readdir(classCheck.realCandidate, { withFileTypes: true }).catch(() => [])) {
        if (item.name.endsWith(META_SUFFIX) || item.name.endsWith(".tmp")) continue;
        const entryPath = path.join(classCheck.realCandidate, item.name);
        const check = await assertContainedEntry(realRoot, entryPath).catch(() => null);
        if (!check?.ok) {
          report.skippedProtected += 1;
          continue;
        }
        const metaPath = `${entryPath}${META_SUFFIX}`;
        const meta = await readValidQuarantineMeta(metaPath);
        if (!meta || Date.parse(meta.expiresAt) > nowMs) {
          report.skippedProtected += 1;
          continue;
        }
        const measured = check.lstat.isDirectory()
          ? await measureContainedDirectory(realRoot, check.realCandidate)
          : check.lstat.isFile() ? { files: 1, bytes: check.lstat.size } : { files: 0, bytes: 0 };
        report.candidateFiles += measured.files;
        report.freedBytes += measured.bytes;
        if (!input.dryRun) {
          try {
            if (check.lstat.isDirectory()) await fs.rm(check.realCandidate, { recursive: true, force: false });
            else await fs.unlink(check.realCandidate);
            await fs.unlink(metaPath).catch(() => undefined);
            report.deletedFiles += measured.files;
          } catch (err) {
            if (classifyFsError(err) === "permission_denied") report.permissionDeniedPaths.push(entryPath);
            else report.errors.push({ path: entryPath, err });
          }
        }
      }
    }
  }
  if (!input.dryRun) await pruneEmptySubdirs(realRoot, realRoot, false);
  return report;
}

export async function preserveCompanyCodexConfigSnapshot(input: {
  instanceRoot?: string;
  companyId: string;
  codexHomeDir: string;
  dryRun: boolean;
}): Promise<{ snapshotDir: string; configTomlPreserved: boolean; pluginCount: number }> {
  const safeCompanyId = input.companyId.trim();
  if (!SEGMENT_RE.test(safeCompanyId)) throw new Error(`Invalid companyId for codex config snapshot: '${input.companyId}'`);
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: input.instanceRoot });
  const snapshotDir = path.join(instanceRoot, "data", "audit", "company-configs", safeCompanyId);
  const configSrc = path.join(input.codexHomeDir, "config.toml");
  const configStat = await fs.lstat(configSrc).catch(() => null);
  const configContent = configStat?.isFile() ? await fs.readFile(configSrc).catch(() => null) : null;
  const pluginEntries = await fs.readdir(path.join(input.codexHomeDir, "plugins"), { withFileTypes: true }).catch(() => []);
  const plugins = pluginEntries.map((e) => ({ name: e.name, kind: e.isDirectory() ? "directory" : e.isSymbolicLink() ? "symlink" : "file" }));

  if (!input.dryRun && (configContent !== null || plugins.length > 0)) {
    await fs.mkdir(snapshotDir, { recursive: true });
    if (configContent !== null) await writeAtomicFile(path.join(snapshotDir, "config.toml"), configContent);
    await writeAtomicFile(path.join(snapshotDir, "plugins-manifest.json"), JSON.stringify({
      schemaVersion: 1, companyId: safeCompanyId, codexHomeDir: path.resolve(input.codexHomeDir),
      capturedAt: new Date().toISOString(), configTomlPreserved: configContent !== null, plugins,
    }, null, 2));
  }
  return { snapshotDir, configTomlPreserved: configContent !== null, pluginCount: plugins.length };
}
