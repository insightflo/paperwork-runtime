import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { readPaperworkEnv } from "@paperwork/shared/env-compat";
import { resolveHomeAwarePath, resolvePaperclipHomeDir, resolvePaperclipInstanceRoot } from "../home-paths.js";

export const PINO_LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type PinoLogLevel = (typeof PINO_LOG_LEVELS)[number];

const LEVEL_ORDER: Record<PinoLogLevel, number> = {
  trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: Number.POSITIVE_INFINITY,
};
const VALID_LEVELS = new Set<string>(PINO_LOG_LEVELS);
const TRUTHY = new Set(["true", "1", "yes", "on"]);
const FALSY = new Set(["false", "0", "no", "off"]);
const SAFE_BASE_RE = /^[a-zA-Z0-9._-]+$/;
const ARCHIVE_FILE_RE = /^(.+?)\.(ndjson\.gz|ndjson|log\.gz|log)$/;
const MINUTE_MS = 60_000, DAY_MS = 86_400_000, MAX_DAYS = 3650;

export interface LogLevelConfig { level: PinoLogLevel; consoleLevel: PinoLogLevel; fileLevel: PinoLogLevel; logDir?: string; }
export interface LogArchiveConfig { enabled: boolean; dir: string; compress: boolean; retentionDays: number; }
export interface DomainArchiveConfig { enabled: boolean; archiveDir: string; compress: boolean; retentionDays: number; }
export interface AuditLogCleanupConfig {
  enabled: boolean; intervalMs: number; worktreeAuditLogTtlDays: number; toolAuditLogTtlDays: number;
  srbDeliveryLogTtlDays: number; archiveEnabled: boolean; archiveDir: string; archiveCompress: boolean; archiveRetentionDays: number;
}
export interface HeartbeatArchiveOverrides {
  enabled: boolean; archiveDir: string; compress: boolean; archiveRetentionDays: number; intervalMs: number; initialDelayMs: number;
}
export interface RunOutputRetentionOverrides { retentionDaysRaw: string | undefined; intervalMs: number; initialDelayMs: number; }
export interface DiskRetentionScheduleOverrides { intervalMs: number; initialDelayMs: number; }
export interface ServiceLogArchiveConfig extends DomainArchiveConfig { logDir?: string; }
export interface RunLogArchiveConfig extends DomainArchiveConfig { runLogBasePath?: string; }
export interface WriteAtomicLogArchiveOptions {
  archiveDir: string; filenameBase: string; payload: string | Buffer; compress: boolean; extension?: "ndjson" | "log";
}
export interface WriteAtomicLogArchiveResult { archivePath: string; checksumPath: string; sha256: string; bytes: number; }

const warnInvalid = (key: string, detail: string) => console.warn(`[log-archive-config] Invalid ${key}; ${detail}`);

export function isValidPinoLogLevel(value: string): value is PinoLogLevel { return VALID_LEVELS.has(value); }

export function mostVerbosePinoLevel(...levels: PinoLogLevel[]): PinoLogLevel {
  return levels.reduce<PinoLogLevel>((best, lvl) => (LEVEL_ORDER[lvl] < LEVEL_ORDER[best] ? lvl : best), "silent");
}

function parseLevel(raw: string | undefined, key: string): PinoLogLevel | null {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return null;
  if (isValidPinoLogLevel(trimmed)) return trimmed;
  warnInvalid(key, `ignoring '${trimmed}'`);
  return null;
}

function parseBoolStrict(raw: string | undefined, fallback: boolean, key: string): boolean {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return fallback;
  if (TRUTHY.has(trimmed)) return true;
  if (FALSY.has(trimmed)) return false;
  warnInvalid(key, `falling back to ${String(fallback)}`);
  return fallback;
}

function parseClampedInt(raw: string | undefined, fallback: number, min: number, max: number, key: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) { warnInvalid(key, `falling back to ${fallback}`); return fallback; }
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

const envBool = (env: NodeJS.ProcessEnv, key: string, fallback: boolean) =>
  parseBoolStrict(readPaperworkEnv(key, undefined, env), fallback, key);
const envInt = (env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) =>
  parseClampedInt(readPaperworkEnv(key, undefined, env), fallback, min, max, key);

function resolveInstanceRoot(env: NodeJS.ProcessEnv, defaultRootDir?: string): string {
  if (defaultRootDir) return path.resolve(defaultRootDir);
  const envHome = readPaperworkEnv("PAPERWORK_HOME", "PAPERCLIP_HOME", env)?.trim();
  const envId = readPaperworkEnv("PAPERWORK_INSTANCE_ID", "PAPERCLIP_INSTANCE_ID", env)?.trim();
  if (envHome) return path.resolve(resolveHomeAwarePath(envHome), "instances", envId || "default");
  if (envId) return path.resolve(resolvePaperclipHomeDir(), "instances", envId);
  return resolvePaperclipInstanceRoot();
}

export function resolveLogLevelConfig(env: NodeJS.ProcessEnv = process.env): LogLevelConfig {
  const parsedRoot = parseLevel(readPaperworkEnv("PAPERWORK_LOG_LEVEL", undefined, env) ?? env.LOG_LEVEL, "PAPERWORK_LOG_LEVEL");
  const parsedConsole = parseLevel(readPaperworkEnv("PAPERWORK_LOG_CONSOLE_LEVEL", undefined, env), "PAPERWORK_LOG_CONSOLE_LEVEL");
  const parsedFile = parseLevel(readPaperworkEnv("PAPERWORK_LOG_FILE_LEVEL", undefined, env), "PAPERWORK_LOG_FILE_LEVEL");
  const rawLogDir = readPaperworkEnv("PAPERWORK_LOG_DIR", "PAPERCLIP_LOG_DIR", env)?.trim();
  return {
    level: parsedRoot ?? "debug",
    consoleLevel: parsedConsole ?? parsedRoot ?? "info",
    fileLevel: parsedFile ?? parsedRoot ?? "debug",
    ...(rawLogDir ? { logDir: resolveHomeAwarePath(rawLogDir) } : {}),
  };
}

export function resolveLogArchiveConfig(env: NodeJS.ProcessEnv = process.env, defaultRootDir?: string): LogArchiveConfig {
  const rawDir = readPaperworkEnv("PAPERWORK_LOG_ARCHIVE_DIR", undefined, env)?.trim();
  return {
    enabled: envBool(env, "PAPERWORK_LOG_ARCHIVE_ENABLED", false),
    dir: rawDir ? resolveHomeAwarePath(rawDir) : path.join(resolveInstanceRoot(env, defaultRootDir), "data", "archives"),
    compress: envBool(env, "PAPERWORK_LOG_ARCHIVE_COMPRESS", true),
    retentionDays: envInt(env, "PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS", 0, 0, MAX_DAYS),
  };
}

function resolveDomainArchive(env: NodeJS.ProcessEnv, prefix: string, subdir: string, unified: LogArchiveConfig): DomainArchiveConfig {
  const rawEnabled = readPaperworkEnv(`${prefix}_ENABLED`, undefined, env);
  const rawDir = readPaperworkEnv(`${prefix}_DIR`, undefined, env)?.trim();
  const rawCompress = readPaperworkEnv(`${prefix}_COMPRESS`, undefined, env);
  const rawRetention = readPaperworkEnv(`${prefix}_RETENTION_DAYS`, undefined, env);
  return {
    enabled: rawEnabled === undefined ? unified.enabled : parseBoolStrict(rawEnabled, false, `${prefix}_ENABLED`),
    archiveDir: rawDir ? resolveHomeAwarePath(rawDir) : path.join(unified.dir, subdir),
    compress: rawCompress === undefined ? unified.compress : parseBoolStrict(rawCompress, true, `${prefix}_COMPRESS`),
    retentionDays: rawRetention === undefined ? unified.retentionDays : parseClampedInt(rawRetention, 0, 0, MAX_DAYS, `${prefix}_RETENTION_DAYS`),
  };
}

export function resolveAuditLogCleanupConfig(env: NodeJS.ProcessEnv = process.env, defaultRootDir?: string): AuditLogCleanupConfig {
  const a = resolveDomainArchive(env, "PAPERWORK_AUDIT_LOG_ARCHIVE", "audit-logs", resolveLogArchiveConfig(env, defaultRootDir));
  return {
    enabled: envBool(env, "PAPERWORK_AUDIT_LOG_CLEANUP_ENABLED", true),
    intervalMs: envInt(env, "PAPERWORK_AUDIT_LOG_CLEANUP_INTERVAL_MS", 60 * MINUTE_MS, MINUTE_MS, 7 * DAY_MS),
    worktreeAuditLogTtlDays: envInt(env, "PAPERWORK_AUDIT_LOG_WORKTREE_TTL_DAYS", 90, 1, MAX_DAYS),
    toolAuditLogTtlDays: envInt(env, "PAPERWORK_AUDIT_LOG_TOOL_TTL_DAYS", 90, 1, MAX_DAYS),
    srbDeliveryLogTtlDays: envInt(env, "PAPERWORK_AUDIT_LOG_SRB_TTL_DAYS", 30, 1, MAX_DAYS),
    archiveEnabled: a.enabled, archiveDir: a.archiveDir, archiveCompress: a.compress, archiveRetentionDays: a.retentionDays,
  };
}

export function resolveHeartbeatArchiveOverrides(env: NodeJS.ProcessEnv = process.env, defaultRootDir?: string): HeartbeatArchiveOverrides {
  const a = resolveDomainArchive(env, "PAPERWORK_HEARTBEAT_ARCHIVE", "heartbeat-runs", resolveLogArchiveConfig(env, defaultRootDir));
  return {
    enabled: a.enabled, archiveDir: a.archiveDir, compress: a.compress, archiveRetentionDays: a.retentionDays,
    intervalMs: envInt(env, "PAPERWORK_HEARTBEAT_ARCHIVE_INTERVAL_MS", 6 * 60 * MINUTE_MS, MINUTE_MS, 7 * DAY_MS),
    initialDelayMs: envInt(env, "PAPERWORK_HEARTBEAT_ARCHIVE_INITIAL_DELAY_MS", 10 * MINUTE_MS, 0, DAY_MS),
  };
}

export function resolveRunOutputRetentionOverrides(env: NodeJS.ProcessEnv = process.env): RunOutputRetentionOverrides {
  return {
    retentionDaysRaw: readPaperworkEnv("PAPERWORK_RUN_OUTPUT_RETENTION_DAYS", "PAPERCLIP_RUN_OUTPUT_RETENTION_DAYS", env),
    intervalMs: envInt(env, "PAPERWORK_RUN_OUTPUT_RETENTION_INTERVAL_MS", DAY_MS, MINUTE_MS, 30 * DAY_MS),
    initialDelayMs: envInt(env, "PAPERWORK_RUN_OUTPUT_RETENTION_INITIAL_DELAY_MS", 5 * MINUTE_MS, 0, DAY_MS),
  };
}

export function resolveDiskRetentionScheduleOverrides(env: NodeJS.ProcessEnv = process.env): DiskRetentionScheduleOverrides {
  return {
    intervalMs: envInt(env, "PAPERWORK_DISK_RETENTION_INTERVAL_MS", DAY_MS, MINUTE_MS, 30 * DAY_MS),
    initialDelayMs: envInt(env, "PAPERWORK_DISK_RETENTION_INITIAL_DELAY_MS", 10 * MINUTE_MS, 0, DAY_MS),
  };
}

export function resolveServiceLogArchiveConfig(env: NodeJS.ProcessEnv = process.env, defaultRootDir?: string): ServiceLogArchiveConfig {
  const a = resolveDomainArchive(env, "PAPERWORK_SERVICE_LOG_ARCHIVE", "service-logs", resolveLogArchiveConfig(env, defaultRootDir));
  const logDir = resolveLogLevelConfig(env).logDir;
  return { ...a, ...(logDir ? { logDir } : {}) };
}

export function resolveRunLogArchiveConfig(env: NodeJS.ProcessEnv = process.env, defaultRootDir?: string): RunLogArchiveConfig {
  const a = resolveDomainArchive(env, "PAPERWORK_RUN_LOG_ARCHIVE", "run-logs", resolveLogArchiveConfig(env, defaultRootDir));
  const rawBase = (readPaperworkEnv("PAPERWORK_RUN_LOG_BASE_PATH", "PAPERCLIP_RUN_LOG_BASE_PATH", env) ?? env.RUN_LOG_BASE_PATH)?.trim();
  return { ...a, ...(rawBase ? { runLogBasePath: resolveHomeAwarePath(rawBase) } : {}) };
}

async function writeFileAtomic(targetPath: string, tmpPath: string, data: Buffer | string): Promise<void> {
  const fh = await fs.open(tmpPath, "w", 0o600);
  try { await fh.writeFile(data); await fh.chmod(0o600); await fh.sync(); } finally { await fh.close(); }
  await fs.rename(tmpPath, targetPath);
}

export async function writeAtomicLogArchive(opts: WriteAtomicLogArchiveOptions): Promise<WriteAtomicLogArchiveResult> {
  const base = opts.filenameBase.trim();
  if (!base || base === "." || base === ".." || !SAFE_BASE_RE.test(base)) {
    throw new Error(`Invalid archive filenameBase '${opts.filenameBase}'`);
  }
  const ext = opts.extension ?? "ndjson";
  const archiveName = opts.compress ? `${base}.${ext}.gz` : `${base}.${ext}`;
  const archivePath = path.join(opts.archiveDir, archiveName);
  const checksumPath = path.join(opts.archiveDir, `${base}.sha256`);
  const rawBuf = Buffer.isBuffer(opts.payload) ? opts.payload : Buffer.from(opts.payload, "utf8");
  const outBuf = opts.compress ? gzipSync(rawBuf) : rawBuf;
  const sha256 = createHash("sha256").update(outBuf).digest("hex");

  await fs.mkdir(opts.archiveDir, { recursive: true });
  const suffix = `${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const archiveTmp = `${archivePath}.${suffix}`;
  const checksumTmp = `${checksumPath}.${suffix}`;
  let archiveRenamed = false;
  try {
    await writeFileAtomic(archivePath, archiveTmp, outBuf);
    archiveRenamed = true;
    await writeFileAtomic(checksumPath, checksumTmp, `${sha256}  ${archiveName}\n`);
  } catch (err) {
    await fs.unlink(archiveTmp).catch(() => {});
    await fs.unlink(checksumTmp).catch(() => {});
    if (archiveRenamed) await fs.unlink(archivePath).catch(() => {});
    throw err;
  }
  return { archivePath, checksumPath, sha256, bytes: outBuf.byteLength };
}

export async function pruneExpiredArchiveFiles(
  archiveDir: string, retentionDays: number, now: Date = new Date(),
): Promise<{ deletedCount: number; freedBytes: number }> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return { deletedCount: 0, freedBytes: 0 };
  let entries;
  try { entries = await fs.readdir(archiveDir, { withFileTypes: true }); } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { deletedCount: 0, freedBytes: 0 };
    throw err;
  }
  const cutoffMs = now.getTime() - retentionDays * DAY_MS;
  let deletedCount = 0, freedBytes = 0;
  const unlinkRegular = async (filePath: string): Promise<void> => {
    const st = await fs.lstat(filePath).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) return;
    await fs.unlink(filePath);
    deletedCount += 1;
    freedBytes += st.size;
  };
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.isDirectory()) continue;
    const match = ARCHIVE_FILE_RE.exec(entry.name);
    if (!match) continue;
    const entryPath = path.join(archiveDir, entry.name);
    const st = await fs.lstat(entryPath).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.mtimeMs >= cutoffMs) continue;
    await fs.unlink(entryPath);
    deletedCount += 1;
    freedBytes += st.size;
    await unlinkRegular(path.join(archiveDir, `${match[1]}.sha256`)).catch(() => {});
    await unlinkRegular(path.join(archiveDir, `${entry.name}.sha256`)).catch(() => {});
  }
  return { deletedCount, freedBytes };
}
