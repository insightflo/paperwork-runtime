/**
 * Audit Log TTL Cleanup Job
 *
 * Deletes (and optionally archives before deleting) old audit log records:
 * - worktree_audit_log (default 90d), tool_audit_log (default 90d), srb_delivery_log (default 30d)
 * - srb_nonces: 10 minutes (handled separately by nonce-cleanup.ts)
 */

import { randomUUID } from "node:crypto";
import type { Db } from "@paperwork/db";
import { worktreeAuditLog, toolAuditLog, srbDeliveryLog } from "@paperwork/db";
import { lt } from "drizzle-orm";
import { logger } from "../middleware/logger.js";
import {
  pruneExpiredArchiveFiles,
  resolveAuditLogCleanupConfig,
  writeAtomicLogArchive,
  type AuditLogCleanupConfig,
  type WriteAtomicLogArchiveResult,
} from "./log-archive-config.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DELETE_CHUNK_SIZE = 1000;

export type AuditLogArchiveKind = "worktree_audit" | "tool_audit" | "srb_delivery";

export interface AuditLogCleanupOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  config?: Partial<AuditLogCleanupConfig>;
  writeArchive?: typeof writeAtomicLogArchive;
}

export interface AuditLogCleanupResult {
  skipped: boolean;
  worktreeAuditLogDeleted: number;
  toolAuditLogDeleted: number;
  srbDeliveryLogDeleted: number;
  archiveFiles: WriteAtomicLogArchiveResult[];
  prunedArchiveFiles: number;
}

interface TableOutcome {
  deleted: number;
  archiveFile: WriteAtomicLogArchiveResult | null;
}

async function cleanupAuditTable(
  db: Db,
  table: typeof worktreeAuditLog | typeof toolAuditLog | typeof srbDeliveryLog,
  kind: AuditLogArchiveKind,
  cutoff: Date,
  now: Date,
  cfg: AuditLogCleanupConfig,
  writeArchive: typeof writeAtomicLogArchive,
): Promise<TableOutcome> {
  if (!cfg.archiveEnabled) {
    const deleted = await db.delete(table).where(lt(table.createdAt, cutoff)).returning({ id: table.id });
    return { deleted: deleted.length, archiveFile: null };
  }

  const rows = await db.select().from(table).where(lt(table.createdAt, cutoff));
  if (rows.length === 0) return { deleted: 0, archiveFile: null };

  const payload = `${rows.map((data) => JSON.stringify({ kind, data })).join("\n")}\n`;
  const filenameBase = `audit-${kind}-${now.toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
  const archiveFile = await writeArchive({
    archiveDir: cfg.archiveDir,
    filenameBase,
    payload,
    compress: cfg.archiveCompress,
    extension: "ndjson",
  });

  const { inArray } = await import("drizzle-orm");
  const ids = rows.map((row) => row.id);
  let deletedCount = 0;
  for (let i = 0; i < ids.length; i += DELETE_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + DELETE_CHUNK_SIZE);
    const deleted = await db.delete(table).where(inArray(table.id, chunk)).returning({ id: table.id });
    deletedCount += deleted.length;
  }
  return { deleted: deletedCount, archiveFile };
}

export async function runAuditLogCleanupOnce(
  db: Db,
  opts: AuditLogCleanupOptions = {},
): Promise<AuditLogCleanupResult> {
  const now = opts.now ?? new Date();
  const cfg: AuditLogCleanupConfig = { ...resolveAuditLogCleanupConfig(opts.env), ...opts.config };
  if (!cfg.enabled) {
    return {
      skipped: true, worktreeAuditLogDeleted: 0, toolAuditLogDeleted: 0,
      srbDeliveryLogDeleted: 0, archiveFiles: [], prunedArchiveFiles: 0,
    };
  }

  const writeArchive = opts.writeArchive ?? writeAtomicLogArchive;
  const nowMs = now.getTime();
  let firstError: unknown;
  let hasError = false;
  const trackError = <T>(promise: Promise<T>): Promise<T> => promise.catch((error) => {
    if (!hasError) { hasError = true; firstError = error; }
    throw error;
  });

  const settled = await Promise.allSettled([
    trackError(cleanupAuditTable(
      db, worktreeAuditLog, "worktree_audit", new Date(nowMs - cfg.worktreeAuditLogTtlDays * DAY_MS), now, cfg, writeArchive,
    )),
    trackError(cleanupAuditTable(
      db, toolAuditLog, "tool_audit", new Date(nowMs - cfg.toolAuditLogTtlDays * DAY_MS), now, cfg, writeArchive,
    )),
    trackError(cleanupAuditTable(
      db, srbDeliveryLog, "srb_delivery", new Date(nowMs - cfg.srbDeliveryLogTtlDays * DAY_MS), now, cfg, writeArchive,
    )),
  ]);
  if (hasError) throw firstError;
  const [wtResult, toolResult, srbResult] = settled;
  if (wtResult.status === "rejected") throw wtResult.reason;
  if (toolResult.status === "rejected") throw toolResult.reason;
  if (srbResult.status === "rejected") throw srbResult.reason;

  const outcomes = [wtResult.value, toolResult.value, srbResult.value];
  const archiveFiles = outcomes.map((o) => o.archiveFile).filter((f): f is WriteAtomicLogArchiveResult => f !== null);
  let prunedArchiveFiles = 0;
  if (cfg.archiveEnabled && cfg.archiveRetentionDays > 0) {
    const pruned = await pruneExpiredArchiveFiles(cfg.archiveDir, cfg.archiveRetentionDays, now);
    prunedArchiveFiles = pruned.deletedCount;
  }

  return {
    skipped: false,
    worktreeAuditLogDeleted: outcomes[0]!.deleted,
    toolAuditLogDeleted: outcomes[1]!.deleted,
    srbDeliveryLogDeleted: outcomes[2]!.deleted,
    archiveFiles,
    prunedArchiveFiles,
  };
}

export async function runAuditLogCleanup(db: Db): Promise<{
  worktreeAuditLogDeleted: number;
  toolAuditLogDeleted: number;
  srbDeliveryLogDeleted: number;
}> {
  const result = await runAuditLogCleanupOnce(db);
  return {
    worktreeAuditLogDeleted: result.worktreeAuditLogDeleted,
    toolAuditLogDeleted: result.toolAuditLogDeleted,
    srbDeliveryLogDeleted: result.srbDeliveryLogDeleted,
  };
}

export function createAuditLogCleanupJob(
  db: Db,
  opts: { env?: NodeJS.ProcessEnv; config?: Partial<AuditLogCleanupConfig>; now?: () => Date } = {},
) {
  const config: AuditLogCleanupConfig = { ...resolveAuditLogCleanupConfig(opts.env), ...opts.config };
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
    if (!config.enabled || runInFlight) return;
    runInFlight = true;
    try {
      const result = await runAuditLogCleanupOnce(db, { now: opts.now ? opts.now() : new Date(), config });
      const total = result.worktreeAuditLogDeleted + result.toolAuditLogDeleted + result.srbDeliveryLogDeleted;
      if (total > 0 || result.archiveFiles.length > 0 || result.prunedArchiveFiles > 0) {
        logger.info(result, "Audit log cleanup: deleted expired records");
      }
    } catch (err) {
      logger.error({ err }, "Audit log cleanup: failed");
    } finally {
      runInFlight = false;
    }
  }

  return {
    start() {
      if (!config.enabled) {
        logger.info({ env: "PAPERWORK_AUDIT_LOG_CLEANUP_ENABLED" }, "Audit log cleanup: disabled by configuration");
        return;
      }
      if (timer) return;
      const currentGeneration = ++generation;
      timer = setInterval(() => {
        if (timer && currentGeneration === generation) void trackRun(run());
      }, config.intervalMs);
      timer.unref?.();
      trackRun(run());
    },
    stop() {
      generation++;
      if (timer) { clearInterval(timer); timer = null; }
    },
    async drain(): Promise<void> {
      while (activeRuns.size > 0) await Promise.allSettled([...activeRuns]);
    },
    config,
  };
}
