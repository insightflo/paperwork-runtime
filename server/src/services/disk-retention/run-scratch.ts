import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { DiskRetentionPolicyReport } from "@paperclipai/shared/types/disk-retention";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";
import { resolveManagedArtifactDir } from "./artifact-resolver.js";
import { recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, resolveAllowlistedRoot } from "./path-guard.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, label: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new Error(`Invalid ${label} UUID for managed run scratch path: '${String(value)}'`);
  }
  return value;
}

export async function isOsTmpdirRoot(candidatePath: string): Promise<boolean> {
  const sysTmpResolved = path.resolve(os.tmpdir());
  const candResolved = path.resolve(candidatePath);
  if (candResolved === sysTmpResolved) return true;
  const [sysTmpReal, candReal] = await Promise.all([
    fs.realpath(sysTmpResolved).catch(() => sysTmpResolved),
    fs.realpath(candResolved).catch(() => null),
  ]);
  return candReal !== null && candReal === sysTmpReal;
}

async function assertNotSymlinkIfExists(targetPath: string, label: string): Promise<void> {
  const stat = await fs.lstat(targetPath).catch((err) => {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw err;
  });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing symlinked ${label}: ${targetPath}`);
  }
}

async function ensureContainedSubdir(realRoot: string, dirPath: string, label: string): Promise<string> {
  let check = await assertContainedEntry(realRoot, dirPath);
  if (!check.ok) {
    if (check.reason !== "missing") {
      throw new Error(`Refusing non-contained ${label} (${check.reason}): ${dirPath}`);
    }
    await fs.mkdir(dirPath, { mode: 0o700 }).catch((err) => {
      if ((err as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw err;
    });
    check = await assertContainedEntry(realRoot, dirPath);
  }
  if (!check.ok || !check.lstat.isDirectory()) {
    const detail = check.ok ? "not_directory" : check.reason;
    throw new Error(`Refusing invalid ${label} (${detail}): ${dirPath}`);
  }
  return check.realCandidate;
}

export function resolveManagedRunScratchDir(input: {
  companyId: string;
  runId: string;
  instanceRoot?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const companyId = assertUuid(input.companyId, "companyId");
  const runId = assertUuid(input.runId, "runId");
  const companyScratchRoot = resolveManagedArtifactDir("build_scratch", {
    companyId,
    instanceRoot: input.instanceRoot,
    env: input.env,
  });
  return path.join(companyScratchRoot, "runs", runId);
}

export async function ensureManagedRunScratchDir(input: {
  companyId: string;
  runId: string;
  instanceRoot?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const companyId = assertUuid(input.companyId, "companyId");
  const runId = assertUuid(input.runId, "runId");
  const companyScratchRoot = resolveManagedArtifactDir("build_scratch", {
    companyId,
    instanceRoot: input.instanceRoot,
    env: input.env,
  });
  if (await isOsTmpdirRoot(companyScratchRoot)) {
    throw new Error(`Refusing managed run scratch root on os.tmpdir(): ${path.resolve(companyScratchRoot)}`);
  }

  await assertNotSymlinkIfExists(path.dirname(companyScratchRoot), "company scratch parent");
  await assertNotSymlinkIfExists(companyScratchRoot, "company scratch root");
  await fs.mkdir(companyScratchRoot, { recursive: true, mode: 0o700 });
  await assertNotSymlinkIfExists(companyScratchRoot, "company scratch root");

  const realScratchRoot = await resolveAllowlistedRoot(companyScratchRoot);
  if (!realScratchRoot || (await isOsTmpdirRoot(realScratchRoot))) {
    throw new Error(`Refusing uncontained or broad managed run scratch root: ${companyScratchRoot}`);
  }

  const realRunsDir = await ensureContainedSubdir(realScratchRoot, path.join(realScratchRoot, "runs"), "scratch runs dir");
  return ensureContainedSubdir(realScratchRoot, path.join(realRunsDir, runId), "run scratch dir");
}

export async function loadActiveRunIds(db: Db): Promise<Set<string>> {
  const rows = extractRows(
    await db.execute(sql`
      SELECT id
      FROM heartbeat_runs
      WHERE status IN ('queued', 'running')
         OR (finalization_version > 0 AND settled_at IS NULL)
    `),
  );
  const ids = new Set<string>();
  for (const row of rows) {
    if (typeof row.id === "string") {
      const trimmed = row.id.trim();
      if (trimmed.length > 0) ids.add(trimmed);
    }
  }
  return ids;
}

export async function measureContainedMaxMtimeMs(
  realRoot: string,
  dirPath: string,
  report: DiskRetentionPolicyReport,
): Promise<{ maxMtimeMs: number; hadUnreadableSubtree: boolean }> {
  let maxMtimeMs = 0;
  let hadUnreadableSubtree = false;

  try {
    const rootStat = await fs.lstat(dirPath);
    maxMtimeMs = rootStat.mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      recordPolicyFsError(report, err, dirPath);
      hadUnreadableSubtree = true;
    }
    return { maxMtimeMs, hadUnreadableSubtree };
  }

  const walk = async (currentDir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        recordPolicyFsError(report, err, currentDir);
        hadUnreadableSubtree = true;
      }
      return;
    }

    for (const entry of entries) {
      const childPath = path.join(currentDir, entry.name);
      let check;
      try {
        check = await assertContainedEntry(realRoot, childPath);
      } catch (err) {
        recordPolicyFsError(report, err, childPath);
        hadUnreadableSubtree = true;
        continue;
      }
      if (!check.ok) continue;
      if (check.lstat.mtimeMs > maxMtimeMs) {
        maxMtimeMs = check.lstat.mtimeMs;
      }
      if (check.lstat.isDirectory()) {
        await walk(check.realCandidate);
      }
    }
  };

  await walk(dirPath);
  return { maxMtimeMs, hadUnreadableSubtree };
}
