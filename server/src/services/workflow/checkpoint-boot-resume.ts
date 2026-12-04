import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { readPaperworkEnv } from "@paperclipai/shared/env-compat";
import { heartbeatRuns, workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { logger as serverLogger } from "../../middleware/logger.js";
import {
  CHECKPOINT_BOOT_RESUME_PER_MIN,
  CHECKPOINT_PAUSE_TTL_HOURS,
  isCheckpointModelEnabledForMission,
} from "./checkpoint-model-flag.js";

export const CHECKPOINT_PAUSE_METADATA_KEY = "checkpointPause";
export const CHECKPOINT_PAUSE_SCHEMA_VERSION = "workflow.checkpoint-pause.v1";

const checkpointPauseSchema = z.object({
  schemaVersion: z.literal(CHECKPOINT_PAUSE_SCHEMA_VERSION),
  pausedAt: z.string().datetime(),
  reason: z.string().min(1).optional(),
}).strict();

type BootCandidate = {
  runId: string;
  companyId: string;
  missionId: string | null;
  pausedAt: Date;
  source: "shutdown_interrupted" | "checkpoint_paused";
};

type BootLogger = {
  warn: (obj: unknown, message?: string) => void;
};

export type CheckpointBootResumeHandle = {
  scheduledCount: number;
  skippedNonCanaryCount: number;
  skippedExpiredCount: number;
  stop(): void;
};

export type CheckpointBootResumeOptions = {
  db: Pick<Db, "select">;
  continueRun: (runId: string, options: {
    idempotencyKey: string;
    companyId: string;
    missionId: string | null;
  }) => unknown | Promise<unknown>;
  bootId?: string;
  now?: Date;
  ratePerMinute?: number;
  ttlHours?: number;
  logger?: BootLogger;
};

function validPauseDate(value: Date | null): Date | null {
  return value && Number.isFinite(value.getTime()) ? value : null;
}

function readCheckpointPause(metadata: Record<string, unknown> | null | undefined): Date | null {
  const parsed = checkpointPauseSchema.safeParse(metadata?.[CHECKPOINT_PAUSE_METADATA_KEY]);
  if (!parsed.success) return null;
  return validPauseDate(new Date(parsed.data.pausedAt));
}

async function loadShutdownInterruptedCandidates(db: Pick<Db, "select">): Promise<BootCandidate[]> {
  const rows = await db.select({
    runId: workflowStepRuns.workflowRunId,
    companyId: workflowRuns.companyId,
    missionId: workflowRuns.missionId,
    finishedAt: heartbeatRuns.finishedAt,
    updatedAt: heartbeatRuns.updatedAt,
    createdAt: heartbeatRuns.createdAt,
  }).from(heartbeatRuns)
    .innerJoin(workflowStepRuns, eq(workflowStepRuns.id, heartbeatRuns.workflowStepRunId))
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(and(eq(heartbeatRuns.status, "failed"), eq(heartbeatRuns.errorCode, "shutdown_interrupted")))
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(200);
  return rows.map((row) => ({
    runId: row.runId,
    companyId: row.companyId,
    missionId: row.missionId,
    pausedAt: row.finishedAt ?? row.updatedAt ?? row.createdAt,
    source: "shutdown_interrupted" as const,
  })).filter((row) => validPauseDate(row.pausedAt) !== null);
}

async function loadCheckpointPausedCandidates(db: Pick<Db, "select">): Promise<BootCandidate[]> {
  const rows = await db.select({
    runId: workflowRuns.id,
    companyId: workflowRuns.companyId,
    missionId: workflowRuns.missionId,
    metadata: workflowRuns.metadata,
  }).from(workflowRuns)
    .where(and(
      inArray(workflowRuns.status, ["pending", "running", "failed"]),
      sql`coalesce(${workflowRuns.metadata}, '{}'::jsonb) ? 'checkpointPause'`,
    ))
    .orderBy(desc(workflowRuns.createdAt))
    .limit(200);
  return rows.flatMap((row) => {
    const pausedAt = readCheckpointPause(row.metadata);
    return pausedAt ? [{
      runId: row.runId,
      companyId: row.companyId,
      missionId: row.missionId,
      pausedAt,
      source: "checkpoint_paused" as const,
    }] : [];
  });
}

function dedupeCandidates(rows: BootCandidate[]): BootCandidate[] {
  const byRun = new Map<string, BootCandidate>();
  for (const row of rows) {
    const existing = byRun.get(row.runId);
    if (!existing || row.pausedAt.getTime() > existing.pausedAt.getTime()) byRun.set(row.runId, row);
  }
  return [...byRun.values()].sort((left, right) => left.pausedAt.getTime() - right.pausedAt.getTime());
}

/**
 * Canary-only boot recovery scheduler. It only schedules continuation timers here;
 * the injected continuation owns the actual CAS/idempotent workflow resume mutation.
 */
export async function scheduleStaggeredCheckpointBootResume(
  options: CheckpointBootResumeOptions,
): Promise<CheckpointBootResumeHandle> {
  const now = options.now ?? new Date();
  const bootId = options.bootId ?? now.toISOString();
  const ratePerMinute = options.ratePerMinute ?? CHECKPOINT_BOOT_RESUME_PER_MIN;
  const ttlHours = options.ttlHours ?? CHECKPOINT_PAUSE_TTL_HOURS;
  const log = options.logger ?? serverLogger;
  const ttlMs = ttlHours * 60 * 60 * 1000;
  const modelConfigured = ["1", "true"].includes((readPaperworkEnv("PAPERWORK_CHECKPOINT_MODEL_ENABLED") ?? "").trim().toLowerCase())
    || (readPaperworkEnv("PAPERWORK_CHECKPOINT_MODEL_CANARY_MISSIONS") ?? "").trim().length > 0;
  if (!modelConfigured) {
    return { scheduledCount: 0, skippedNonCanaryCount: 0, skippedExpiredCount: 0, stop() {} };
  }
  const candidates = dedupeCandidates([
    ...await loadShutdownInterruptedCandidates(options.db),
    ...await loadCheckpointPausedCandidates(options.db),
  ]);

  let skippedNonCanaryCount = 0;
  let skippedExpiredCount = 0;
  const eligible: BootCandidate[] = [];
  for (const candidate of candidates) {
    if (!isCheckpointModelEnabledForMission(candidate.missionId)) {
      skippedNonCanaryCount += 1;
      continue;
    }
    if (now.getTime() - candidate.pausedAt.getTime() > ttlMs) {
      skippedExpiredCount += 1;
      continue;
    }
    eligible.push(candidate);
  }

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const intervalMs = Math.max(1, Math.ceil(60_000 / ratePerMinute));
  eligible.forEach((candidate, index) => {
    const idempotencyKey = `boot-resume:${bootId}:${candidate.runId}`;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          await options.continueRun(candidate.runId, {
            idempotencyKey,
            companyId: candidate.companyId,
            missionId: candidate.missionId,
          });
        } catch (err) {
          log.warn({ err, runId: candidate.runId, idempotencyKey }, "checkpoint boot resume continuation failed");
        }
      })();
    }, index * intervalMs);
    (timer as { unref?: () => void }).unref?.();
    timers.push(timer);
  });

  return {
    scheduledCount: eligible.length,
    skippedNonCanaryCount,
    skippedExpiredCount,
    stop() {
      for (const timer of timers.splice(0)) clearTimeout(timer);
    },
  };
}
