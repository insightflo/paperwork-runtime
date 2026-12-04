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

export async function safeUnlinkFile(
  realRoot: string,
  filePath: string,
  dryRun: boolean,
): Promise<{ ok: boolean; deleted: boolean; bytes: number; reason?: string }> {
  const check = await assertContainedEntry(realRoot, filePath);
  if (!check.ok) {
    return { ok: false, deleted: false, bytes: 0, reason: check.reason };
  }
  if (!check.lstat.isFile()) {
    return { ok: false, deleted: false, bytes: 0, reason: "not_file" };
  }
  const bytes = check.lstat.size;
  if (dryRun) {
    return { ok: true, deleted: false, bytes };
  }
  await fs.unlink(check.realCandidate);
  return { ok: true, deleted: true, bytes };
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
