import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import type {
  DiskFilesystemStats,
  DiskPressureEventSummary,
  DiskPressureLevel,
  DiskPressureThresholds,
  EffectiveDiskRetentionPolicy,
} from "@paperclipai/shared/types/disk-retention";
import { logger } from "../../middleware/logger.js";
import { instanceSettingsService, logActivity } from "../index.js";
import { resolveEffectiveInstanceRoot } from "./artifact-resolver.js";
import { resolveEffectiveDiskRetentionPolicy } from "./config.js";
import { getDiskRetentionRunState, runDiskRetentionSweep, type RunDiskRetentionSweepOptions } from "./index.js";

export const DISK_PRESSURE_INTERVAL_MS = 15 * 60 * 1000;
export const DISK_PRESSURE_INITIAL_DELAY_MS = 60 * 1000;
export const DISK_PRESSURE_HYSTERESIS_PERCENT = 2;

export type StatfsFn = (targetPath: string) => Promise<{
  bsize: number | bigint;
  blocks: number | bigint;
  bfree: number | bigint;
  bavail: number | bigint;
}>;

export interface DiskPressureSnapshot {
  filesystem: DiskFilesystemStats;
  thresholds: DiskPressureThresholds;
  level: DiskPressureLevel;
  checkedAt: string;
  lastEvent: DiskPressureEventSummary | null;
}

export interface HealthDiskPressureSummary {
  level: DiskPressureLevel;
  physicalUsedPercent: number;
  checkedAt: string;
}

export interface EvaluateDiskPressureOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
  targetPath?: string;
  statfs?: StatfsFn;
  policy?: EffectiveDiskRetentionPolicy;
  sweepOpts?: Omit<RunDiskRetentionSweepOptions, "dryRun" | "policy">;
}

const state = {
  lastSnapshot: null as DiskPressureSnapshot | null,
  lastEvent: null as DiskPressureEventSummary | null,
  warningLatched: false,
  lastWarningEmittedAtMs: null as number | null,
  criticalLatched: false,
  lastCriticalEmittedAtMs: null as number | null,
  lastAutoSweepAtMs: null as number | null,
};

export function resetDiskPressureStateForTests(): void {
  state.lastSnapshot = null;
  state.lastEvent = null;
  state.warningLatched = false;
  state.lastWarningEmittedAtMs = null;
  state.criticalLatched = false;
  state.lastCriticalEmittedAtMs = null;
  state.lastAutoSweepAtMs = null;
}

export const getLastDiskPressureSnapshot = (): DiskPressureSnapshot | null => state.lastSnapshot;
export const getLastDiskPressureEvent = (): DiskPressureEventSummary | null => state.lastEvent;

export function getHealthDiskPressureSummary(): HealthDiskPressureSummary | null {
  if (!state.lastSnapshot) return null;
  return {
    level: state.lastSnapshot.level,
    physicalUsedPercent: state.lastSnapshot.filesystem.physicalUsedPercent,
    checkedAt: state.lastSnapshot.checkedAt,
  };
}

export function extractDiskPressureThresholds(effective: EffectiveDiskRetentionPolicy): DiskPressureThresholds {
  return {
    monitorEnabled: effective.pressureMonitorEnabled.value,
    warnPercent: effective.diskPressureWarnPercent.value,
    autoSweepPercent: effective.diskPressureAutoSweepPercent.value,
    criticalPercent: effective.diskPressureCriticalPercent.value,
    cooldownMinutes: effective.pressureCooldownMinutes.value,
  };
}

export function classifyDiskPressureLevel(usedPercent: number, thresholds: DiskPressureThresholds): DiskPressureLevel {
  if (usedPercent >= thresholds.criticalPercent) return "critical";
  if (usedPercent >= thresholds.autoSweepPercent) return "auto_sweep";
  if (usedPercent >= thresholds.warnPercent) return "warning";
  return "ok";
}

export function updateCachedDiskPressureSnapshot(
  filesystem: DiskFilesystemStats,
  thresholds: DiskPressureThresholds,
  now: Date = new Date(),
): DiskPressureSnapshot {
  const level = classifyDiskPressureLevel(filesystem.physicalUsedPercent, thresholds);
  const snapshot: DiskPressureSnapshot = { filesystem, thresholds, level, checkedAt: now.toISOString(), lastEvent: state.lastEvent };
  state.lastSnapshot = snapshot;
  return snapshot;
}

async function statfsWithFallback(startPath: string, statfsFn: StatfsFn) {
  let current = path.resolve(startPath);
  for (;;) {
    try {
      return { stat: await statfsFn(current), resolvedPath: current };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const parent = path.dirname(current);
      if ((code === "ENOENT" || code === "ENOTDIR") && parent !== current) { current = parent; continue; }
      throw err;
    }
  }
}

export async function measureDiskFilesystemStats(opts?: {
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
  targetPath?: string;
  statfs?: StatfsFn;
}): Promise<DiskFilesystemStats> {
  const initialTarget = opts?.targetPath ? path.resolve(opts.targetPath) : resolveEffectiveInstanceRoot({ instanceRoot: opts?.instanceRoot, env: opts?.env });
  const { stat, resolvedPath } = await statfsWithFallback(initialTarget, opts?.statfs ?? ((p) => fs.statfs(p)));
  const bsize = Number(stat.bsize);
  const physicalTotalBytes = Math.max(0, Number(stat.blocks) * bsize);
  const physicalFreeBytes = Math.max(0, Number(stat.bfree) * bsize);
  const physicalAvailableBytes = Math.max(0, Number(stat.bavail) * bsize);
  const physicalUsedBytes = Math.max(0, physicalTotalBytes - physicalAvailableBytes);
  const physicalUsedPercent = physicalTotalBytes > 0 ? Math.min(100, Math.round((physicalUsedBytes / physicalTotalBytes) * 1000) / 10) : 0;
  return {
    targetPath: resolvedPath,
    physicalTotalBytes,
    physicalUsedBytes,
    physicalFreeBytes,
    physicalAvailableBytes,
    physicalUsedPercent,
    measurementBasis: "statfs_physical",
  };
}

async function broadcastPressureActivity(
  db: Db,
  action: "instance.disk.pressure_warning" | "instance.disk.pressure_auto_sweep" | "instance.disk.pressure_critical",
  details: Record<string, unknown>,
): Promise<void> {
  try {
    const companyIds = await instanceSettingsService(db).listCompanyIds();
    await Promise.all(companyIds.map((companyId) => logActivity(db, {
      companyId, actorType: "system", actorId: "disk-pressure-watcher", action, entityType: "instance_settings", entityId: "default", details,
    })));
  } catch (err) {
    logger.warn({ err, action }, "Failed to write disk pressure activity_log entry");
  }
}

const canEmit = (latched: boolean, lastAt: number | null, nowMs: number, cooldownMs: number) =>
  !latched || (lastAt !== null && nowMs - lastAt >= cooldownMs);

export async function evaluateDiskPressure(db: Db, opts: EvaluateDiskPressureOptions = {}): Promise<DiskPressureSnapshot> {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const effective = opts.policy ?? (await resolveEffectiveDiskRetentionPolicy(db, { env: opts.env }));
  const thresholds = extractDiskPressureThresholds(effective);
  const cooldownMs = thresholds.cooldownMinutes * 60_000;
  const statfsOpts = { env: opts.env, instanceRoot: opts.instanceRoot, targetPath: opts.targetPath, statfs: opts.statfs };
  const beforeStats = await measureDiskFilesystemStats(statfsOpts);
  let activeStats = beforeStats;
  let activeLevel = classifyDiskPressureLevel(activeStats.physicalUsedPercent, thresholds);

  if (beforeStats.physicalUsedPercent < thresholds.warnPercent - DISK_PRESSURE_HYSTERESIS_PERCENT) state.warningLatched = false;
  if (beforeStats.physicalUsedPercent < thresholds.criticalPercent - DISK_PRESSURE_HYSTERESIS_PERCENT) state.criticalLatched = false;

  if (thresholds.monitorEnabled) {
    const canAutoSweep = beforeStats.physicalUsedPercent >= thresholds.autoSweepPercent && effective.enabled.value &&
      !getDiskRetentionRunState().inFlight && (state.lastAutoSweepAtMs === null || nowMs - state.lastAutoSweepAtMs >= cooldownMs);
    if (canAutoSweep) {
      const preview = await runDiskRetentionSweep(db, { ...opts.sweepOpts, dryRun: true, policy: effective, now });
      logger.warn({ usedPercent: beforeStats.physicalUsedPercent, previewCandidateFiles: preview.totals.candidateFiles, previewFreedBytes: preview.totals.freedBytes }, "Disk pressure auto-sweep dry-run preview completed");
      const live = await runDiskRetentionSweep(db, { ...opts.sweepOpts, dryRun: false, policy: effective, now });
      state.lastAutoSweepAtMs = nowMs;
      activeStats = await measureDiskFilesystemStats(statfsOpts);
      activeLevel = classifyDiskPressureLevel(activeStats.physicalUsedPercent, thresholds);
      const reclaimedFilesystemBytes = Math.max(0, beforeStats.physicalUsedBytes - activeStats.physicalUsedBytes);
      state.lastEvent = {
        level: activeLevel, action: "auto_sweep", usedPercent: activeStats.physicalUsedPercent, occurredAt: now.toISOString(),
        reclaimedFilesystemBytes, previewCandidateFiles: preview.totals.candidateFiles, previewFreedBytes: preview.totals.freedBytes,
      };
      logger.warn({ beforeUsedPercent: beforeStats.physicalUsedPercent, afterUsedPercent: activeStats.physicalUsedPercent, deletedFiles: live.totals.deletedFiles, reclaimedFilesystemBytes }, "Disk pressure triggered automatic retention sweep");
      await broadcastPressureActivity(db, "instance.disk.pressure_auto_sweep", {
        beforeUsedPercent: beforeStats.physicalUsedPercent, afterUsedPercent: activeStats.physicalUsedPercent,
        previewCandidateFiles: preview.totals.candidateFiles, previewFreedBytes: preview.totals.freedBytes,
        deletedFiles: live.totals.deletedFiles, freedBytes: live.totals.freedBytes, reclaimedFilesystemBytes,
      });
    } else if (activeLevel === "warning" && canEmit(state.warningLatched, state.lastWarningEmittedAtMs, nowMs, cooldownMs)) {
      state.warningLatched = true;
      state.lastWarningEmittedAtMs = nowMs;
      state.lastEvent = { level: "warning", action: "warning", usedPercent: activeStats.physicalUsedPercent, occurredAt: now.toISOString() };
      logger.warn({ usedPercent: activeStats.physicalUsedPercent, warnPercent: thresholds.warnPercent }, "Disk pressure warning threshold exceeded");
      await broadcastPressureActivity(db, "instance.disk.pressure_warning", { usedPercent: activeStats.physicalUsedPercent, thresholdPercent: thresholds.warnPercent });
    }
    if (activeStats.physicalUsedPercent >= thresholds.criticalPercent && canEmit(state.criticalLatched, state.lastCriticalEmittedAtMs, nowMs, cooldownMs)) {
      state.criticalLatched = true;
      state.lastCriticalEmittedAtMs = nowMs;
      state.lastEvent = { level: "critical", action: "critical", usedPercent: activeStats.physicalUsedPercent, occurredAt: now.toISOString() };
      logger.error({ usedPercent: activeStats.physicalUsedPercent, criticalPercent: thresholds.criticalPercent }, "Disk pressure critical threshold exceeded");
      await broadcastPressureActivity(db, "instance.disk.pressure_critical", { usedPercent: activeStats.physicalUsedPercent, thresholdPercent: thresholds.criticalPercent });
    }
  }
  return updateCachedDiskPressureSnapshot(activeStats, thresholds, now);
}

export function createDiskPressureWatcherJob(
  db: Db,
  opts?: { initialDelayMs?: number; intervalMs?: number; evalOpts?: Omit<EvaluateDiskPressureOptions, "now"> },
) {
  const initialDelayMs = opts?.initialDelayMs ?? DISK_PRESSURE_INITIAL_DELAY_MS;
  const intervalMs = opts?.intervalMs ?? DISK_PRESSURE_INTERVAL_MS;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let generation = 0;
  const activeRuns = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => { activeRuns.add(p); void p.finally(() => activeRuns.delete(p)); return p; };
  const tick = () => evaluateDiskPressure(db, opts?.evalOpts).catch((err) => { logger.error({ err }, "Disk pressure watcher tick failed"); return null; });
  return {
    start(): void {
      if (initialTimer || intervalTimer) return;
      const currentGen = ++generation;
      initialTimer = setTimeout(() => {
        initialTimer = null;
        if (currentGen !== generation) return;
        void track(tick());
        intervalTimer = setInterval(() => { if (currentGen === generation) void track(tick()); }, intervalMs);
        intervalTimer.unref?.();
      }, initialDelayMs);
      initialTimer.unref?.();
    },
    stop(): void {
      generation += 1;
      if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
      if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
    },
    drain: (): Promise<void> => Promise.all([...activeRuns]).then(() => {}),
    runNow: (runOpts?: EvaluateDiskPressureOptions) => track(evaluateDiskPressure(db, runOpts)),
  };
}
