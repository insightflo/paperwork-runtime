import { randomUUID } from "node:crypto";
import type { Db } from "@paperwork/db";
import type {
  DiskRetentionPolicyName,
  DiskRetentionPolicyReport,
  DiskRetentionRunReport,
  EffectiveDiskRetentionPolicy,
} from "@paperwork/shared/types/disk-retention";
import { DISK_RETENTION_POLICY_NAMES } from "@paperwork/shared/validators/disk-retention";
import { logger } from "../../middleware/logger.js";
import { resolveDiskRetentionScheduleOverrides } from "../log-archive-config.js";
import { runAgentWorkspacesRetention, type AgentWorkspaceRetentionOptions } from "./agent-workspaces.js";
import { runBuildScratchRetention, type BuildScratchRetentionOptions } from "./build-scratch.js";
import { resolveEffectiveDiskRetentionPolicy } from "./config.js";
import { runDbDumpsRetention, type DbDumpsRetentionOptions } from "./db-dumps.js";
import { runImagegenCacheRetention, type ImagegenCacheRetentionOptions } from "./imagegen-cache.js";
import { runProducedWorkMediaRetention, type ProducedWorkMediaOptions } from "./produced-work-media.js";
import { purgeExpiredQuarantine } from "./quarantine.js";
import { runRunLogsRetention, type RunLogRetentionOptions } from "./run-logs.js";
import { runServiceLogsRetention, type ServiceLogRetentionOptions } from "./service-logs.js";
import { runSessionLogsRetention, type SessionLogRetentionOptions } from "./session-logs.js";
import { runWorkClonesRetention, type WorkCloneRetentionOptions } from "./work-clones.js";

export const DISK_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DISK_RETENTION_INITIAL_DELAY_MS = 10 * 60 * 1000;

export class DiskRetentionAlreadyRunningError extends Error {
  constructor() {
    super("disk_retention_already_running");
    this.name = "DiskRetentionAlreadyRunningError";
  }
}

export interface RunDiskRetentionSweepOptions {
  dryRun?: boolean;
  policies?: DiskRetentionPolicyName[];
  now?: Date;
  policy?: EffectiveDiskRetentionPolicy;
  sessionLogsOpts?: SessionLogRetentionOptions;
  runLogsOpts?: RunLogRetentionOptions;
  workClonesOpts?: WorkCloneRetentionOptions;
  producedWorkMediaOpts?: ProducedWorkMediaOptions;
  dbDumpsOpts?: DbDumpsRetentionOptions;
  imagegenCacheOpts?: ImagegenCacheRetentionOptions;
  agentWorkspacesOpts?: AgentWorkspaceRetentionOptions;
  buildScratchOpts?: BuildScratchRetentionOptions;
  serviceLogsOpts?: ServiceLogRetentionOptions;
  quarantineOpts?: { instanceRoot?: string };
}

let inFlightPromise: Promise<DiskRetentionRunReport> | null = null;
let lastRunReport: DiskRetentionRunReport | null = null;

export function getDiskRetentionRunState(): {
  inFlight: boolean;
  lastRun: DiskRetentionRunReport | null;
} {
  return { inFlight: inFlightPromise !== null, lastRun: lastRunReport };
}

export function resetDiskRetentionRunStateForTests(): void {
  inFlightPromise = null;
  lastRunReport = null;
}

async function runSinglePolicy(
  db: Db,
  policyName: DiskRetentionPolicyName,
  effective: EffectiveDiskRetentionPolicy,
  opts: RunDiskRetentionSweepOptions,
  dryRun: boolean,
): Promise<DiskRetentionPolicyReport> {
  switch (policyName) {
    case "session_logs":
      return runSessionLogsRetention(db, effective, { dryRun, now: opts.now, ...opts.sessionLogsOpts });
    case "run_logs":
      return runRunLogsRetention(db, effective, { dryRun, now: opts.now, ...opts.runLogsOpts });
    case "work_clones":
      return runWorkClonesRetention(db, effective, { dryRun, now: opts.now, ...opts.workClonesOpts });
    case "produced_work_media":
      return runProducedWorkMediaRetention(db, effective, { dryRun, now: opts.now, ...opts.producedWorkMediaOpts });
    case "db_dumps":
      return runDbDumpsRetention(db, effective, { dryRun, ...opts.dbDumpsOpts });
    case "imagegen_cache":
      return runImagegenCacheRetention(db, effective, { dryRun, now: opts.now, ...opts.imagegenCacheOpts });
    case "agent_workspaces":
      return runAgentWorkspacesRetention(db, effective, { dryRun, now: opts.now, ...opts.agentWorkspacesOpts });
    case "build_scratch":
      return runBuildScratchRetention(db, effective, { dryRun, now: opts.now, ...opts.buildScratchOpts });
    case "service_log":
      return runServiceLogsRetention(db, effective, { dryRun, now: opts.now, ...opts.serviceLogsOpts });
  }
}

export async function runDiskRetentionSweep(
  db: Db,
  opts: RunDiskRetentionSweepOptions = {},
): Promise<DiskRetentionRunReport> {
  if (inFlightPromise) {
    throw new DiskRetentionAlreadyRunningError();
  }
  const dryRun = opts.dryRun ?? true;
  const startedAtDate = new Date();
  const execution = (async () => {
    const effective = opts.policy ?? (await resolveEffectiveDiskRetentionPolicy(db));
    const selected = opts.policies?.length ? opts.policies : DISK_RETENTION_POLICY_NAMES;
    const reports: DiskRetentionPolicyReport[] = [];

    for (const policyName of selected) {
      const report = await runSinglePolicy(db, policyName, effective, opts, dryRun);
      reports.push(report);
      logger[report.errors.length > 0 ? "warn" : "info"](
        {
          policy: report.policy,
          dryRun: report.dryRun,
          candidateFiles: report.candidateFiles,
          deletedFiles: report.deletedFiles,
          quarantinedFiles: report.quarantinedFiles ?? 0,
          freedBytes: report.freedBytes,
          skippedProtected: report.skippedProtected,
          permissionDeniedCount: report.permissionDeniedCount ?? 0,
          errors: report.errors,
          ...(report.skippedReason ? { skippedReason: report.skippedReason } : {}),
        },
        "Disk retention policy pass finished",
      );
    }

    const quarantineInstanceRoot =
      opts.quarantineOpts?.instanceRoot ??
      opts.agentWorkspacesOpts?.instanceRoot ??
      opts.serviceLogsOpts?.instanceRoot ??
      opts.buildScratchOpts?.instanceRoot;
    const quarantinePurge = await purgeExpiredQuarantine({
      instanceRoot: quarantineInstanceRoot,
      now: opts.now,
      dryRun,
    });
    if (quarantinePurge.permissionDeniedPaths.length > 0) {
      logger.warn(
        {
          permissionDeniedCount: quarantinePurge.permissionDeniedPaths.length,
          samplePermissionDeniedPaths: quarantinePurge.permissionDeniedPaths.slice(0, 5),
        },
        "Disk retention quarantine purge skipped permission-denied paths",
      );
    }

    const finishedAtDate = new Date();
    const runReport: DiskRetentionRunReport = {
      runId: randomUUID(),
      startedAt: startedAtDate.toISOString(),
      finishedAt: finishedAtDate.toISOString(),
      durationMs: Math.max(0, finishedAtDate.getTime() - startedAtDate.getTime()),
      dryRun,
      effectivePolicy: effective,
      policies: reports,
      totals: {
        candidateFiles: reports.reduce((acc, r) => acc + r.candidateFiles, 0) + quarantinePurge.candidateFiles,
        deletedFiles: reports.reduce((acc, r) => acc + r.deletedFiles, 0) + quarantinePurge.deletedFiles,
        freedBytes: reports.reduce((acc, r) => acc + r.freedBytes, 0) + quarantinePurge.freedBytes,
        skippedProtected: reports.reduce((acc, r) => acc + r.skippedProtected, 0) + quarantinePurge.skippedProtected,
        errorCount: reports.reduce((acc, r) => acc + r.errors.length, 0) + quarantinePurge.errors.length,
        quarantinedFiles: reports.reduce((acc, r) => acc + (r.quarantinedFiles ?? 0), 0),
        permissionDeniedCount: reports.reduce((acc, r) => acc + (r.permissionDeniedCount ?? 0), 0) + quarantinePurge.permissionDeniedPaths.length,
      },
    };
    lastRunReport = runReport;
    return runReport;
  })();

  inFlightPromise = execution;
  try {
    return await execution;
  } finally {
    if (inFlightPromise === execution) {
      inFlightPromise = null;
    }
  }
}

export function createDiskRetentionJob(
  db: Db,
  opts?: { initialDelayMs?: number; intervalMs?: number; env?: NodeJS.ProcessEnv },
) {
  const schedule = resolveDiskRetentionScheduleOverrides(opts?.env);
  const initialDelayMs = opts?.initialDelayMs ?? schedule.initialDelayMs;
  const intervalMs = opts?.intervalMs ?? schedule.intervalMs;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let generation = 0;
  const activeRuns = new Set<Promise<unknown>>();

  async function runScheduledTick(): Promise<DiskRetentionRunReport | null> {
    if (inFlightPromise) {
      logger.info({ skipped: "in_flight" }, "Disk retention scheduled sweep skipped");
      return null;
    }
    try {
      const effective = await resolveEffectiveDiskRetentionPolicy(db);
      if (!effective.enabled.value) {
        logger.info({ skipped: "disabled" }, "Disk retention scheduled sweep skipped");
        return null;
      }
      return await runDiskRetentionSweep(db, { dryRun: false, policy: effective });
    } catch (err) {
      logger.error({ err }, "Disk retention scheduled sweep failed");
      return null;
    }
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    activeRuns.add(promise);
    void promise.finally(() => activeRuns.delete(promise));
    return promise;
  }

  return {
    start(): void {
      if (initialTimer || intervalTimer) return;
      const currentGen = ++generation;
      initialTimer = setTimeout(() => {
        initialTimer = null;
        if (currentGen !== generation) return;
        void track(runScheduledTick());
        intervalTimer = setInterval(() => {
          if (currentGen !== generation) return;
          void track(runScheduledTick());
        }, intervalMs);
        intervalTimer.unref?.();
      }, initialDelayMs);
      initialTimer.unref?.();
    },
    stop(): void {
      generation += 1;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (intervalTimer) {
        clearInterval(intervalTimer);
        intervalTimer = null;
      }
    },
    drain(): Promise<void> {
      return Promise.all([...activeRuns]).then(() => {});
    },
    runNow: (runOpts?: RunDiskRetentionSweepOptions) => track(runDiskRetentionSweep(db, runOpts)),
  };
}

export { resolveEffectiveDiskRetentionPolicy } from "./config.js";
