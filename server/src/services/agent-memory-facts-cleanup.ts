import type { Db } from "@paperwork/db";
import { agentMemoryFacts } from "@paperwork/db";
import { and, inArray, isNotNull, sql } from "drizzle-orm";
import { logger } from "../middleware/logger.js";

export const DEFAULT_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
export const DEFAULT_CLEANUP_BATCH_SIZE = 500;
export const MAX_CLEANUP_BATCH_SIZE = 5000;

function normalizeBatchSize(batchSize?: number): number {
  if (batchSize === undefined || !Number.isFinite(batchSize)) {
    return DEFAULT_CLEANUP_BATCH_SIZE;
  }
  const floored = Math.floor(batchSize);
  if (floored < 1) return 1;
  if (floored > MAX_CLEANUP_BATCH_SIZE) return MAX_CLEANUP_BATCH_SIZE;
  return floored;
}

function normalizeIntervalMs(intervalMs?: number): number {
  if (intervalMs === undefined || !Number.isFinite(intervalMs)) {
    return DEFAULT_CLEANUP_INTERVAL_MS;
  }
  const floored = Math.floor(intervalMs);
  return floored < 1 ? 1 : floored;
}

export async function cleanupExpiredAgentMemoryFacts(
  db: Db,
  opts?: { batchSize?: number },
): Promise<number> {
  const limit = normalizeBatchSize(opts?.batchSize);
  const expiredBatch = db
    .select({ id: agentMemoryFacts.id })
    .from(agentMemoryFacts)
    .where(and(isNotNull(agentMemoryFacts.expiresAt), sql`${agentMemoryFacts.expiresAt} < now()`))
    .limit(limit);

  const deleted = await db
    .delete(agentMemoryFacts)
    .where(inArray(agentMemoryFacts.id, expiredBatch))
    .returning({ id: agentMemoryFacts.id });
  return deleted.length;
}

export interface AgentMemoryFactsCleanupJobOptions {
  intervalMs?: number;
  batchSize?: number;
  runCleanup?: (db: Db) => Promise<number>;
}

export function createAgentMemoryFactsCleanupJob(
  db: Db,
  opts?: AgentMemoryFactsCleanupJobOptions,
) {
  const intervalMs = normalizeIntervalMs(opts?.intervalMs);
  const executeCleanup =
    opts?.runCleanup ??
    ((targetDb: Db) => cleanupExpiredAgentMemoryFacts(targetDb, { batchSize: opts?.batchSize }));

  let timer: ReturnType<typeof setInterval> | null = null;
  let generation = 0;
  let runInFlight = false;
  const activeRuns = new Set<Promise<void>>();

  function trackRun(promise: Promise<void>): Promise<void> {
    activeRuns.add(promise);
    void promise.then(() => activeRuns.delete(promise), () => activeRuns.delete(promise));
    return promise;
  }

  async function run(): Promise<void> {
    if (runInFlight) return;
    runInFlight = true;
    try {
      const count = await executeCleanup(db);
      if (count > 0) {
        logger.info({ count }, "Agent memory facts cleanup: deleted expired facts");
      }
    } catch (err) {
      logger.error({ err }, "Agent memory facts cleanup: failed");
    } finally {
      runInFlight = false;
    }
  }

  return {
    start() {
      if (timer) return;
      const currentGeneration = ++generation;
      timer = setInterval(() => {
        if (timer && currentGeneration === generation) void trackRun(run());
      }, intervalMs);
      timer.unref?.();
      void trackRun(run());
    },

    stop() {
      generation++;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },

    async drain(): Promise<void> {
      while (activeRuns.size > 0) {
        await Promise.allSettled([...activeRuns]);
      }
    },
  };
}

export type AgentMemoryFactsCleanupJob = ReturnType<typeof createAgentMemoryFactsCleanupJob>;
