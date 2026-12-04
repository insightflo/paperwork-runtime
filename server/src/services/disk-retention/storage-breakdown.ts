import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { ARTIFACT_CLASS_REGISTRY, type ArtifactClassDefinition } from "@paperclipai/shared/disk-retention/artifact-registry";
import type {
  ArtifactClassStorageUsage,
  DiskStorageBreakdownReport,
  EffectiveDiskRetentionPolicy,
} from "@paperclipai/shared/types/disk-retention";
import { resolveArtifactClassRoots } from "./artifact-resolver.js";
import { resolveEffectiveDiskRetentionPolicy } from "./config.js";
import {
  classifyDiskPressureLevel,
  extractDiskPressureThresholds,
  getLastDiskPressureEvent,
  measureDiskFilesystemStats,
  updateCachedDiskPressureSnapshot,
  type StatfsFn,
} from "./disk-pressure.js";
import { assertContainedEntry, resolveAllowlistedRoot } from "./path-guard.js";

export const STORAGE_BREAKDOWN_TTL_MS = 60_000;
export const STORAGE_BREAKDOWN_REFRESH_DEBOUNCE_MS = 5_000;
export const STORAGE_BREAKDOWN_CLASS_TIMEOUT_MS = 3_000;
export const STORAGE_BREAKDOWN_OVERALL_TIMEOUT_MS = 8_000;
export const STORAGE_BREAKDOWN_MAX_ENTRIES_PER_CLASS = 50_000;

export interface GetDiskStorageBreakdownOptions {
  forceRefresh?: boolean;
  now?: Date;
  ttlMs?: number;
  minRefreshAgeMs?: number;
  perClassTimeoutMs?: number;
  overallTimeoutMs?: number;
  maxEntriesPerClass?: number;
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
  targetPath?: string;
  statfs?: StatfsFn;
  policy?: EffectiveDiskRetentionPolicy;
}

const cacheState = {
  report: null as DiskStorageBreakdownReport | null,
  computedAtMs: 0,
  inFlight: null as Promise<DiskStorageBreakdownReport> | null,
};

export function resetStorageBreakdownCacheForTests(): void {
  cacheState.report = null;
  cacheState.computedAtMs = 0;
  cacheState.inFlight = null;
}

const isPermissionDenied = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
};

interface WalkState {
  logicalBytes: number;
  allocatedBytes: number;
  fileCount: number;
  permissionDeniedCount: number;
  entriesVisited: number;
  truncated: boolean;
  rootsScanned: string[];
}

async function walkContainedRoot(
  realRoot: string,
  currentDir: string,
  walk: WalkState,
  deadlineMs: number,
  maxEntries: number,
): Promise<void> {
  if (walk.truncated || Date.now() >= deadlineMs || walk.entriesVisited >= maxEntries) {
    walk.truncated = true;
    return;
  }
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch (err) {
    if (isPermissionDenied(err)) walk.permissionDeniedCount += 1;
    return;
  }
  for (const entry of entries) {
    if (Date.now() >= deadlineMs || walk.entriesVisited >= maxEntries) {
      walk.truncated = true;
      return;
    }
    walk.entriesVisited += 1;
    let check;
    try {
      check = await assertContainedEntry(realRoot, path.join(currentDir, entry.name));
    } catch (err) {
      if (isPermissionDenied(err)) walk.permissionDeniedCount += 1;
      continue;
    }
    if (!check.ok) continue;
    if (check.lstat.isDirectory()) {
      await walkContainedRoot(realRoot, check.realCandidate, walk, deadlineMs, maxEntries);
      if (walk.truncated) return;
    } else if (check.lstat.isFile()) {
      walk.fileCount += 1;
      walk.logicalBytes += check.lstat.size;
      const blocks = typeof check.lstat.blocks === "number" && Number.isFinite(check.lstat.blocks) ? check.lstat.blocks : null;
      walk.allocatedBytes += blocks !== null ? blocks * 512 : check.lstat.size;
    }
  }
}

async function scanArtifactClass(
  db: Db,
  def: ArtifactClassDefinition,
  effective: EffectiveDiskRetentionPolicy,
  opts: { instanceRoot?: string; env?: NodeJS.ProcessEnv; overallDeadlineMs: number; perClassTimeoutMs: number; maxEntriesPerClass: number },
): Promise<ArtifactClassStorageUsage> {
  const walk: WalkState = {
    logicalBytes: 0, allocatedBytes: 0, fileCount: 0, permissionDeniedCount: 0, entriesVisited: 0, truncated: false, rootsScanned: [],
  };
  const classDeadlineMs = Math.min(opts.overallDeadlineMs, Date.now() + opts.perClassTimeoutMs);
  if (Date.now() >= classDeadlineMs) {
    walk.truncated = true;
  } else {
    const candidateRoots = await resolveArtifactClassRoots(db, def.id, {
      instanceRoot: opts.instanceRoot, env: opts.env, includeSharedCliSessions: effective.includeSharedCliSessions.value,
    });
    const seen = new Set<string>();
    for (const rootPath of candidateRoots) {
      if (Date.now() >= classDeadlineMs || walk.entriesVisited >= opts.maxEntriesPerClass) { walk.truncated = true; break; }
      let realRoot: string | null = null;
      try {
        realRoot = await resolveAllowlistedRoot(rootPath);
      } catch (err) {
        if (isPermissionDenied(err)) walk.permissionDeniedCount += 1;
        continue;
      }
      if (!realRoot || seen.has(realRoot)) continue;
      seen.add(realRoot);
      walk.rootsScanned.push(realRoot);
      await walkContainedRoot(realRoot, realRoot, walk, classDeadlineMs, opts.maxEntriesPerClass);
    }
  }
  return {
    classId: def.id, label: def.label, kind: def.kind, reproducible: def.reproducible,
    logicalBytes: walk.logicalBytes, allocatedBytes: walk.allocatedBytes, fileCount: walk.fileCount,
    permissionDeniedCount: walk.permissionDeniedCount, truncated: walk.truncated, rootsScanned: walk.rootsScanned,
  };
}

async function computeDiskStorageBreakdown(db: Db, opts: GetDiskStorageBreakdownOptions): Promise<DiskStorageBreakdownReport> {
  const now = opts.now ?? new Date();
  const effective = opts.policy ?? (await resolveEffectiveDiskRetentionPolicy(db, { env: opts.env }));
  const thresholds = extractDiskPressureThresholds(effective);
  const filesystem = await measureDiskFilesystemStats({ env: opts.env, instanceRoot: opts.instanceRoot, targetPath: opts.targetPath, statfs: opts.statfs });
  const pressureLevel = classifyDiskPressureLevel(filesystem.physicalUsedPercent, thresholds);
  const perClassTimeoutMs = opts.perClassTimeoutMs ?? STORAGE_BREAKDOWN_CLASS_TIMEOUT_MS;
  const overallDeadlineMs = Date.now() + (opts.overallTimeoutMs ?? STORAGE_BREAKDOWN_OVERALL_TIMEOUT_MS);
  const maxEntriesPerClass = opts.maxEntriesPerClass ?? STORAGE_BREAKDOWN_MAX_ENTRIES_PER_CLASS;

  const classes: ArtifactClassStorageUsage[] = [];
  for (const def of ARTIFACT_CLASS_REGISTRY) {
    classes.push(await scanArtifactClass(db, def, effective, {
      instanceRoot: opts.instanceRoot, env: opts.env, overallDeadlineMs, perClassTimeoutMs, maxEntriesPerClass,
    }));
  }

  const totalTrackedLogicalBytes = classes.reduce((s, c) => s + c.logicalBytes, 0);
  const totalTrackedAllocatedBytes = classes.reduce((s, c) => s + c.allocatedBytes, 0);
  filesystem.logicalWalkBytes = totalTrackedLogicalBytes;
  updateCachedDiskPressureSnapshot(filesystem, thresholds, now);

  return {
    filesystem, thresholds, pressureLevel, classes, totalTrackedLogicalBytes, totalTrackedAllocatedBytes,
    cached: false, computedAt: now.toISOString(), lastPressureEvent: getLastDiskPressureEvent(),
  };
}

export async function getDiskStorageBreakdown(db: Db, opts: GetDiskStorageBreakdownOptions = {}): Promise<DiskStorageBreakdownReport> {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const ttlMs = opts.ttlMs ?? STORAGE_BREAKDOWN_TTL_MS;
  const minRefreshAgeMs = opts.minRefreshAgeMs ?? STORAGE_BREAKDOWN_REFRESH_DEBOUNCE_MS;
  if (cacheState.report) {
    const ageMs = nowMs - cacheState.computedAtMs;
    const withinTtl = ageMs >= 0 && ageMs < ttlMs;
    const debounced = Boolean(opts.forceRefresh) && ageMs >= 0 && ageMs < minRefreshAgeMs;
    if (withinTtl && (!opts.forceRefresh || debounced)) return { ...cacheState.report, cached: true };
  }
  if (cacheState.inFlight) return cacheState.inFlight;
  const execution = computeDiskStorageBreakdown(db, { ...opts, now })
    .then((report) => { cacheState.report = report; cacheState.computedAtMs = nowMs; return report; })
    .finally(() => { if (cacheState.inFlight === execution) cacheState.inFlight = null; });
  cacheState.inFlight = execution;
  return execution;
}
