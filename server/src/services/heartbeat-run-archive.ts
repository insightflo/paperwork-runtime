import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { Db } from "@paperwork/db";
import { resolveHomeAwarePath } from "../home-paths.js";
import { logger } from "../middleware/logger.js";
import { resolveEffectiveInstanceRoot } from "./disk-retention/artifact-resolver.js";
import {
  deleteArchivedHeartbeatRuns, loadHeartbeatArchiveBundle,
  selectHeartbeatArchiveCandidates, type HeartbeatArchiveBundle,
} from "./heartbeat-run-archive-write.js";
import { defaultIsBackupActive } from "./heartbeat-run-output-retention-shared.js";

export const DEFAULT_HEARTBEAT_ARCHIVE_DAYS = 90;
export const DEFAULT_HEARTBEAT_ARCHIVE_BATCH_SIZE = 100;
export const DEFAULT_HEARTBEAT_ARCHIVE_MAX_BATCHES = 10;
export const DEFAULT_HEARTBEAT_ARCHIVE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const INITIAL_DELAY_MS = 10 * 60 * 1000;

export interface HeartbeatArchiveConfig {
  enabled: boolean; retentionDays: number; batchSize: number;
  maxBatchesPerCycle: number; intervalMs: number; archiveDir: string;
}

export interface HeartbeatArchiveFileResult {
  archivePath: string; checksumPath: string; sha256: string; bytes: number; recordCount: number;
}

export interface HeartbeatArchiveCycleResult {
  skippedBecauseBackup: boolean; dryRun: boolean; batches: number; candidateCount: number;
  candidateIds: string[]; archivedRuns: number; deletedRuns: number; archiveFiles: HeartbeatArchiveFileResult[];
}

export interface RunHeartbeatArchiveOptions {
  now?: Date; config?: Partial<HeartbeatArchiveConfig>; dryRun?: boolean;
  isBackupActive?: (db: Db) => Promise<boolean>; writeArchive?: typeof writeHeartbeatArchiveFile;
}

function parseClampedInt(raw: string | undefined, fallback: number, min: number, max?: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  const intVal = Math.trunc(parsed);
  return max !== undefined ? Math.min(max, Math.max(min, intVal)) : Math.max(min, intVal);
}

export function resolveHeartbeatRunArchiveConfig(env: NodeJS.ProcessEnv = process.env): HeartbeatArchiveConfig {
  const rawEnabled = env.PAPERWORK_HEARTBEAT_ARCHIVE_ENABLED?.trim().toLowerCase() ?? "";
  const rawDir = env.PAPERWORK_HEARTBEAT_ARCHIVE_DIR?.trim();
  return {
    enabled: rawEnabled === "true" || rawEnabled === "1",
    retentionDays: parseClampedInt(env.PAPERWORK_HEARTBEAT_ARCHIVE_DAYS, DEFAULT_HEARTBEAT_ARCHIVE_DAYS, 30),
    batchSize: parseClampedInt(env.PAPERWORK_HEARTBEAT_ARCHIVE_BATCH_SIZE, DEFAULT_HEARTBEAT_ARCHIVE_BATCH_SIZE, 1, 500),
    maxBatchesPerCycle: parseClampedInt(env.PAPERWORK_HEARTBEAT_ARCHIVE_MAX_BATCHES, DEFAULT_HEARTBEAT_ARCHIVE_MAX_BATCHES, 1, 100),
    intervalMs: DEFAULT_HEARTBEAT_ARCHIVE_INTERVAL_MS,
    archiveDir: rawDir
      ? resolveHomeAwarePath(rawDir)
      : path.join(resolveEffectiveInstanceRoot({ env }), "data", "archives", "heartbeat-runs"),
  };
}

async function writeFileAtomic(targetPath: string, tmpPath: string, data: Buffer | string): Promise<void> {
  const fh = await fs.open(tmpPath, "w", 0o600);
  try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
  await fs.rename(tmpPath, targetPath);
}

export async function writeHeartbeatArchiveFile(
  archiveDir: string,
  bundle: HeartbeatArchiveBundle,
  now: Date,
  batchId: string,
): Promise<HeartbeatArchiveFileResult> {
  const safeBatchId = batchId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeBatchId) throw new Error("Invalid archive batchId");
  const stem = `heartbeat-runs-${now.toISOString().slice(0, 10)}-${safeBatchId}`;
  const archiveBase = `${stem}.ndjson.gz`;
  const archivePath = path.join(archiveDir, archiveBase);
  const checksumPath = path.join(archiveDir, `${stem}.sha256`);
  const lines = [
    ...bundle.runs.map((data) => JSON.stringify({ kind: "run", data })),
    ...bundle.events.map((data) => JSON.stringify({ kind: "event", data })),
    ...bundle.finalizations.map((data) => JSON.stringify({ kind: "finalization", data })),
    ...bundle.finalizationSteps.map((data) => JSON.stringify({ kind: "finalization_step", data })),
  ];
  const gzBytes = gzipSync(Buffer.from(lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8"));
  const sha256 = createHash("sha256").update(gzBytes).digest("hex");

  await fs.mkdir(archiveDir, { recursive: true });
  let archiveRenamed = false;
  try {
    await writeFileAtomic(archivePath, `${archivePath}.tmp`, gzBytes);
    archiveRenamed = true;
    await writeFileAtomic(checksumPath, `${checksumPath}.tmp`, `${sha256}  ${archiveBase}\n`);
  } catch (err) {
    await fs.unlink(`${archivePath}.tmp`).catch(() => {});
    await fs.unlink(`${checksumPath}.tmp`).catch(() => {});
    if (archiveRenamed) await fs.unlink(archivePath).catch(() => {});
    throw err;
  }
  return { archivePath, checksumPath, sha256, bytes: gzBytes.byteLength, recordCount: lines.length };
}

async function checkBackupActive(db: Db, fn: (db: Db) => Promise<boolean>): Promise<boolean> {
  try { return await fn(db); } catch (err) {
    logger.warn({ err }, "Heartbeat run archive: backup check failed; skipping cycle (fail-closed)");
    return true;
  }
}

export async function runHeartbeatRunArchiveOnce(
  db: Db,
  opts: RunHeartbeatArchiveOptions = {},
): Promise<HeartbeatArchiveCycleResult> {
  const now = opts.now ?? new Date();
  const cfg: HeartbeatArchiveConfig = { ...resolveHeartbeatRunArchiveConfig(), ...opts.config };
  const dryRun = opts.dryRun === true;
  const isBackupActive = opts.isBackupActive ?? defaultIsBackupActive;
  const writeArchive = opts.writeArchive ?? writeHeartbeatArchiveFile;
  const cutoff = new Date(now.getTime() - cfg.retentionDays * 24 * 60 * 60 * 1000);
  const res: HeartbeatArchiveCycleResult = {
    skippedBecauseBackup: false, dryRun, batches: 0, candidateCount: 0,
    candidateIds: [], archivedRuns: 0, deletedRuns: 0, archiveFiles: [],
  };
  for (let i = 0; i < cfg.maxBatchesPerCycle; i += 1) {
    if (await checkBackupActive(db, isBackupActive)) {
      res.skippedBecauseBackup = true;
      logger.info({ batches: res.batches }, "Heartbeat run archive: skipped while backup is active");
      return res;
    }
    const runIds = await selectHeartbeatArchiveCandidates(db, cutoff, cfg.batchSize);
    if (runIds.length === 0) break;
    res.candidateCount += runIds.length;
    res.candidateIds.push(...runIds);
    if (dryRun) break;

    const bundle = await loadHeartbeatArchiveBundle(db, runIds);
    if (bundle.runs.length === 0) break;
    let fileResult: HeartbeatArchiveFileResult;
    try {
      fileResult = await writeArchive(cfg.archiveDir, bundle, now, randomUUID().slice(0, 8));
    } catch (err) {
      logger.error({ err, batchIndex: i, runCount: runIds.length }, "Heartbeat run archive: write failed; aborting deletion");
      throw err;
    }
    res.deletedRuns += await deleteArchivedHeartbeatRuns(db, runIds);
    res.archiveFiles.push(fileResult);
    res.archivedRuns += bundle.runs.length;
    res.batches += 1;
    if (runIds.length < cfg.batchSize) break;
  }
  return res;
}

export function createHeartbeatRunArchiveJob(
  db: Db,
  opts: { env?: NodeJS.ProcessEnv; config?: Partial<HeartbeatArchiveConfig>; initialDelayMs?: number; isBackupActive?: (db: Db) => Promise<boolean>; now?: () => Date } = {},
) {
  const config: HeartbeatArchiveConfig = { ...resolveHeartbeatRunArchiveConfig(opts.env), ...opts.config };
  const initialDelayMs = opts.initialDelayMs ?? INITIAL_DELAY_MS;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let generation = 0;
  const activeRuns = new Set<Promise<void>>();
  const trackRun = (p: Promise<unknown>) => {
    const t = p.then(() => undefined, () => undefined);
    activeRuns.add(t);
    void t.then(() => activeRuns.delete(t), () => activeRuns.delete(t));
  };
  const runPass = async () => {
    if (!config.enabled) return;
    try {
      const r = await runHeartbeatRunArchiveOnce(db, { now: opts.now ? opts.now() : new Date(), config, isBackupActive: opts.isBackupActive });
      if (r.deletedRuns > 0 || r.skippedBecauseBackup) logger.info({ batches: r.batches, archivedRuns: r.archivedRuns, deletedRuns: r.deletedRuns, skippedBecauseBackup: r.skippedBecauseBackup }, "Heartbeat run archive: cycle complete");
    } catch (err) { logger.error({ err }, "Heartbeat run archive: cycle failed"); }
  };
  return {
    start() {
      if (!config.enabled) { logger.info({ env: "PAPERWORK_HEARTBEAT_ARCHIVE_ENABLED" }, "Heartbeat run archive: disabled by configuration"); return; }
      if (initialTimer || intervalTimer) return;
      const gen = ++generation;
      initialTimer = setTimeout(() => {
        initialTimer = null;
        if (gen !== generation) return;
        trackRun(runPass());
        intervalTimer = setInterval(() => { if (gen === generation) trackRun(runPass()); }, config.intervalMs);
      }, initialDelayMs);
    },
    stop() {
      generation += 1;
      if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
      if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
    },
    drain: () => Promise.all([...activeRuns]).then(() => {}),
    config,
  };
}
