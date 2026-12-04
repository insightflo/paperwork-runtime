import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolvePaperclipHomeDir, resolvePaperclipInstanceRoot } from "../../home-paths.js";

function forbiddenTopLevelRoots(): Set<string> {
  const home = path.resolve(os.homedir());
  return new Set([
    path.parse(home).root,
    path.resolve("/"),
    home,
    path.resolve(os.tmpdir()),
    path.resolve(resolvePaperclipHomeDir()),
    path.resolve(resolvePaperclipInstanceRoot()),
    path.join(home, ".codex"),
    path.join(home, ".pi"),
    path.join(home, ".pi", "agent"),
  ]);
}

export async function resolveAllowlistedRoot(rootPath: string): Promise<string | null> {
  const resolved = path.resolve(rootPath);
  if (forbiddenTopLevelRoots().has(resolved)) {
    throw new Error(`Refusing disk retention on broad root path: ${resolved}`);
  }
  let realRoot: string;
  try {
    realRoot = await fs.realpath(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
  if (forbiddenTopLevelRoots().has(realRoot)) {
    throw new Error(`Refusing disk retention on broad realpath root: ${realRoot}`);
  }
  const stat = await fs.lstat(realRoot).catch(() => null);
  if (!stat || !stat.isDirectory()) return null;
  return realRoot;
}

export type ContainedEntryResult =
  | { ok: true; lstat: Stats; realCandidate: string }
  | { ok: false; reason: "symlink" | "outside_root" | "missing" };

export async function assertContainedEntry(
  realRoot: string,
  candidatePath: string,
): Promise<ContainedEntryResult> {
  let lstat: Stats;
  try {
    lstat = await fs.lstat(candidatePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    throw err;
  }
  if (lstat.isSymbolicLink()) {
    return { ok: false, reason: "symlink" };
  }
  const realParent = await fs.realpath(path.dirname(candidatePath));
  const realCandidate = path.join(realParent, path.basename(candidatePath));
  const rel = path.relative(realRoot, realCandidate);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, reason: "outside_root" };
  }
  return { ok: true, lstat, realCandidate };
}

export interface SafeUnlinkResult {
  ok: boolean;
  deleted: boolean;
  bytes: number;
  reason?: string;
  errorCode?: string;
}

export interface SafeRemoveDirResult {
  ok: boolean;
  removed: boolean;
  reason?: string;
  errorCode?: string;
}

const PERMISSION_DENIED_CODES = new Set(["EACCES", "EPERM"]);
const BUSY_OR_LOCKED_CODES = new Set(["EBUSY", "EAGAIN", "ETXTBSY"]);

function classifyNonFatalFsCode(err: unknown): { reason: "permission_denied" | "busy_or_locked" | "missing"; errorCode: string } | null {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (!code) return null;
  if (code === "ENOENT") return { reason: "missing", errorCode: code };
  if (PERMISSION_DENIED_CODES.has(code)) return { reason: "permission_denied", errorCode: code };
  if (BUSY_OR_LOCKED_CODES.has(code)) return { reason: "busy_or_locked", errorCode: code };
  return null;
}

async function safeAssertContained(
  realRoot: string,
  targetPath: string,
): Promise<ContainedEntryResult | { ok: false; reason: string; errorCode: string }> {
  try {
    return await assertContainedEntry(realRoot, targetPath);
  } catch (err) {
    const classified = classifyNonFatalFsCode(err);
    if (classified) return { ok: false, ...classified };
    throw err;
  }
}

export async function safeUnlinkFile(
  realRoot: string,
  filePath: string,
  dryRun: boolean,
): Promise<SafeUnlinkResult> {
  const check = await safeAssertContained(realRoot, filePath);
  if (!check.ok) {
    return {
      ok: false,
      deleted: false,
      bytes: 0,
      reason: check.reason,
      ...("errorCode" in check ? { errorCode: check.errorCode } : {}),
    };
  }
  if (!check.lstat.isFile()) {
    return { ok: false, deleted: false, bytes: 0, reason: "not_file" };
  }
  const bytes = check.lstat.size;
  if (dryRun) return { ok: true, deleted: false, bytes };
  try {
    await fs.unlink(check.realCandidate);
    return { ok: true, deleted: true, bytes };
  } catch (err) {
    const classified = classifyNonFatalFsCode(err);
    if (classified) return { ok: false, deleted: false, bytes: 0, ...classified };
    throw err;
  }
}

export async function safeRemoveDirIfEmpty(
  realRoot: string,
  dirPath: string,
  dryRun: boolean,
): Promise<SafeRemoveDirResult> {
  const check = await safeAssertContained(realRoot, dirPath);
  if (!check.ok) {
    return {
      ok: false,
      removed: false,
      reason: check.reason,
      ...("errorCode" in check ? { errorCode: check.errorCode } : {}),
    };
  }
  if (!check.lstat.isDirectory()) {
    return { ok: false, removed: false, reason: "not_directory" };
  }
  try {
    const remaining = await fs.readdir(check.realCandidate);
    if (remaining.length > 0) return { ok: false, removed: false, reason: "not_empty" };
    if (dryRun) return { ok: true, removed: false };
    await fs.rmdir(check.realCandidate);
    return { ok: true, removed: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOTEMPTY" || code === "EEXIST") {
      return { ok: false, removed: false, reason: "not_empty", errorCode: code };
    }
    const classified = classifyNonFatalFsCode(err);
    if (classified) return { ok: false, removed: false, ...classified };
    throw err;
  }
}

export async function pruneEmptySubdirs(
  realRoot: string,
  dirPath: string,
  dryRun: boolean,
): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const childPath = path.join(dirPath, entry.name);
    const check = await assertContainedEntry(realRoot, childPath);
    if (!check.ok || !check.lstat.isDirectory()) continue;
    await pruneEmptySubdirs(realRoot, check.realCandidate, dryRun);
    if (!dryRun) {
      const remaining = await fs.readdir(check.realCandidate).catch(() => ["nonempty"]);
      if (remaining.length === 0) {
        await fs.rmdir(check.realCandidate).catch(() => undefined);
      }
    }
  }
}

export async function measureContainedDirectory(
  realRoot: string,
  dirPath: string,
): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const walk = async (currentDir: string): Promise<void> => {
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const childPath = path.join(currentDir, entry.name);
      const check = await assertContainedEntry(realRoot, childPath);
      if (!check.ok) continue;
      if (check.lstat.isDirectory()) {
        await walk(check.realCandidate);
      } else if (check.lstat.isFile()) {
        files += 1;
        bytes += check.lstat.size;
      }
    }
  };
  await walk(dirPath);
  return { files, bytes };
}
