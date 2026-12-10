import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pruneExpiredArchiveFiles,
  resolveAuditLogCleanupConfig,
  resolveDiskRetentionScheduleOverrides,
  resolveHeartbeatArchiveOverrides,
  resolveLogArchiveConfig,
  resolveLogLevelConfig,
  resolveRunLogArchiveConfig,
  resolveRunOutputRetentionOverrides,
  resolveServiceLogArchiveConfig,
  writeAtomicLogArchive,
} from "../services/log-archive-config.js";

const tmpDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("resolveLogLevelConfig", () => {
  it("preserves backward-compatible defaults when unset and propagates PAPERWORK_LOG_LEVEL", () => {
    expect(resolveLogLevelConfig({})).toEqual({ level: "debug", consoleLevel: "info", fileLevel: "debug" });
    expect(resolveLogLevelConfig({ PAPERWORK_LOG_LEVEL: "warn" })).toEqual({ level: "warn", consoleLevel: "warn", fileLevel: "warn" });
    expect(resolveLogLevelConfig({ LOG_LEVEL: "ERROR" })).toEqual({ level: "error", consoleLevel: "error", fileLevel: "error" });
    expect(resolveLogLevelConfig({
      PAPERWORK_LOG_LEVEL: "warn",
      PAPERWORK_LOG_CONSOLE_LEVEL: "error",
      PAPERWORK_LOG_FILE_LEVEL: "debug",
    })).toEqual({ level: "warn", consoleLevel: "error", fileLevel: "debug" });
  });

  it("applies PAPERWORK_LOG_DIR > PAPERCLIP_LOG_DIR and falls back on invalid levels", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveLogLevelConfig({
      PAPERWORK_LOG_LEVEL: "verbose",
      PAPERWORK_LOG_CONSOLE_LEVEL: "loud",
      PAPERWORK_LOG_DIR: "/tmp/pw-logs",
      PAPERCLIP_LOG_DIR: "/tmp/pc-logs",
    })).toEqual({ level: "debug", consoleLevel: "info", fileLevel: "debug", logDir: path.resolve("/tmp/pw-logs") });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(resolveLogLevelConfig({ PAPERCLIP_LOG_DIR: "/tmp/pc-logs" }).logDir).toBe(path.resolve("/tmp/pc-logs"));
  });
});

describe("resolveLogArchiveConfig & domain resolvers", () => {
  it("returns fail-closed defaults when env is unset", () => {
    const root = path.resolve("/tmp/pw-inst");
    expect(resolveLogArchiveConfig({}, root)).toEqual({
      enabled: false, dir: path.join(root, "data", "archives"), compress: true, retentionDays: 0,
    });
    expect(resolveAuditLogCleanupConfig({}, root)).toMatchObject({
      enabled: true, intervalMs: 3_600_000, worktreeAuditLogTtlDays: 90, toolAuditLogTtlDays: 90,
      srbDeliveryLogTtlDays: 30, archiveEnabled: false, archiveDir: path.join(root, "data", "archives", "audit-logs"),
      archiveCompress: true, archiveRetentionDays: 0,
    });
    expect(resolveHeartbeatArchiveOverrides({}, root)).toMatchObject({
      enabled: false, archiveDir: path.join(root, "data", "archives", "heartbeat-runs"),
      compress: true, archiveRetentionDays: 0, intervalMs: 6 * 3_600_000, initialDelayMs: 600_000,
    });
    expect(resolveDiskRetentionScheduleOverrides({})).toEqual({ intervalMs: 86_400_000, initialDelayMs: 600_000 });
  });

  it("enforces domain > PAPERWORK > PAPERCLIP > unified precedence and fail-closed validation", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env: NodeJS.ProcessEnv = {
      PAPERWORK_LOG_ARCHIVE_ENABLED: "true",
      PAPERWORK_LOG_ARCHIVE_DIR: "/tmp/unified-archives",
      PAPERWORK_LOG_ARCHIVE_COMPRESS: "false",
      PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS: "45",
      PAPERWORK_AUDIT_LOG_ARCHIVE_ENABLED: "invalid-bool",
      PAPERWORK_AUDIT_LOG_WORKTREE_TTL_DAYS: "120",
      PAPERWORK_HEARTBEAT_ARCHIVE_DIR: "/tmp/hb-custom",
      PAPERWORK_HEARTBEAT_ARCHIVE_RETENTION_DAYS: "99999",
      PAPERWORK_RUN_OUTPUT_RETENTION_DAYS: "14",
      PAPERCLIP_RUN_OUTPUT_RETENTION_DAYS: "3",
      PAPERWORK_RUN_LOG_BASE_PATH: "/tmp/pw-run-logs",
      RUN_LOG_BASE_PATH: "/tmp/legacy-run-logs",
      PAPERWORK_SERVICE_LOG_ARCHIVE_COMPRESS: "true",
      PAPERWORK_DISK_RETENTION_INTERVAL_MS: "1000",
    };

    const audit = resolveAuditLogCleanupConfig(env);
    expect(audit).toMatchObject({
      archiveEnabled: false,
      archiveDir: path.join(path.resolve("/tmp/unified-archives"), "audit-logs"),
      archiveCompress: false,
      archiveRetentionDays: 45,
      worktreeAuditLogTtlDays: 120,
    });
    expect(resolveHeartbeatArchiveOverrides(env)).toMatchObject({
      enabled: true, archiveDir: path.resolve("/tmp/hb-custom"), compress: false, archiveRetentionDays: 3650,
    });
    expect(resolveRunOutputRetentionOverrides(env).retentionDaysRaw).toBe("14");
    expect(resolveRunOutputRetentionOverrides({ PAPERCLIP_RUN_OUTPUT_RETENTION_DAYS: "5" }).retentionDaysRaw).toBe("5");
    expect(resolveRunLogArchiveConfig(env).runLogBasePath).toBe(path.resolve("/tmp/pw-run-logs"));
    expect(resolveRunLogArchiveConfig({ RUN_LOG_BASE_PATH: "/tmp/legacy-run-logs" }).runLogBasePath).toBe(path.resolve("/tmp/legacy-run-logs"));
    expect(resolveServiceLogArchiveConfig(env).compress).toBe(true);
    expect(resolveDiskRetentionScheduleOverrides(env).intervalMs).toBe(60_000);
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe("writeAtomicLogArchive & pruneExpiredArchiveFiles", () => {
  it("writes compressed and uncompressed archives atomically with mode 0600 and sha256 sidecar", async () => {
    const dir = await makeTempDir("pw-log-archive-");
    const payload = '{"id":1}\n{"id":2}\n';

    const gz = await writeAtomicLogArchive({ archiveDir: dir, filenameBase: "audit-2026-12-11", payload, compress: true });
    expect(gz.archivePath).toBe(path.join(dir, "audit-2026-12-11.ndjson.gz"));
    expect(gz.checksumPath).toBe(path.join(dir, "audit-2026-12-11.sha256"));
    const gzBytes = await fs.readFile(gz.archivePath);
    expect(gunzipSync(gzBytes).toString("utf8")).toBe(payload);
    expect(createHash("sha256").update(gzBytes).digest("hex")).toBe(gz.sha256);
    expect(await fs.readFile(gz.checksumPath, "utf8")).toBe(`${gz.sha256}  audit-2026-12-11.ndjson.gz\n`);
    expect((await fs.stat(gz.archivePath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(gz.checksumPath)).mode & 0o777).toBe(0o600);

    const plain = await writeAtomicLogArchive({ archiveDir: dir, filenameBase: "plain-batch", payload, compress: false });
    expect(plain.archivePath).toBe(path.join(dir, "plain-batch.ndjson"));
    expect(await fs.readFile(plain.archivePath, "utf8")).toBe(payload);
    expect((await fs.readdir(dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    await expect(
      writeAtomicLogArchive({ archiveDir: dir, filenameBase: "../escape", payload, compress: true }),
    ).rejects.toThrow(/Invalid archive filenameBase/);

    // Fail-closed cleanup when checksum target collides with a directory
    const blockerDir = path.join(dir, "collide.sha256");
    await fs.mkdir(blockerDir);
    await expect(
      writeAtomicLogArchive({ archiveDir: dir, filenameBase: "collide", payload, compress: true }),
    ).rejects.toThrow();
    const afterFail = await fs.readdir(dir);
    expect(afterFail.filter((n) => n.startsWith("collide.ndjson") || n.endsWith(".tmp"))).toEqual([]);
  });

  it("prunes only expired archive files + matching sha256 and skips retentionDays<=0, symlinks, dirs, and other files", async () => {
    const dir = await makeTempDir("pw-log-prune-");
    const now = new Date("2026-12-11T00:00:00Z");
    const oldTime = new Date(now.getTime() - 40 * 86_400_000);
    const freshTime = new Date(now.getTime() - 5 * 86_400_000);

    const oldGz = await writeAtomicLogArchive({ archiveDir: dir, filenameBase: "old-batch", payload: "old\n", compress: true });
    const freshGz = await writeAtomicLogArchive({ archiveDir: dir, filenameBase: "fresh-batch", payload: "fresh\n", compress: true });
    const oldLog = path.join(dir, "server-old.log");
    const keepTxt = path.join(dir, "keep.txt");
    const subdir = path.join(dir, "nested.ndjson");
    const symlinkTarget = path.join(dir, "target.txt");
    const symlinkPath = path.join(dir, "link.ndjson.gz");

    await fs.writeFile(oldLog, "old log line\n");
    await fs.writeFile(keepTxt, "do not delete\n");
    await fs.mkdir(subdir);
    await fs.writeFile(symlinkTarget, "symlink target\n");
    await fs.symlink(symlinkTarget, symlinkPath);

    for (const p of [oldGz.archivePath, oldGz.checksumPath, oldLog, keepTxt]) await fs.utimes(p, oldTime, oldTime);
    await fs.utimes(freshGz.archivePath, freshTime, freshTime);

    expect(await pruneExpiredArchiveFiles(dir, 0, now)).toEqual({ deletedCount: 0, freedBytes: 0 });
    expect(await pruneExpiredArchiveFiles(path.join(dir, "missing"), 30, now)).toEqual({ deletedCount: 0, freedBytes: 0 });

    const res = await pruneExpiredArchiveFiles(dir, 30, now);
    expect(res.deletedCount).toBe(3);
    expect(res.freedBytes).toBeGreaterThan(0);

    const remaining = new Set(await fs.readdir(dir));
    expect(remaining.has("old-batch.ndjson.gz")).toBe(false);
    expect(remaining.has("old-batch.sha256")).toBe(false);
    expect(remaining.has("server-old.log")).toBe(false);
    expect(remaining.has("fresh-batch.ndjson.gz")).toBe(true);
    expect(remaining.has("fresh-batch.sha256")).toBe(true);
    expect(remaining.has("keep.txt")).toBe(true);
    expect(remaining.has("nested.ndjson")).toBe(true);
    expect(remaining.has("link.ndjson.gz")).toBe(true);
  });
});
