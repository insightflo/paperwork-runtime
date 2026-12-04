import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveDiskRetentionPolicyFromSettings } from "../services/disk-retention/config.js";
import { runDbDumpsRetention } from "../services/disk-retention/db-dumps.js";
import { runRunLogsRetention } from "../services/disk-retention/run-logs.js";
import { runSessionLogsRetention } from "../services/disk-retention/session-logs.js";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function writeAgedFile(filePath: string, content: string, ageDays: number): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  const mtime = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  await fs.utimes(filePath, mtime, mtime);
}

function makeMockDb(queryHandler: (sqlText: string) => unknown[] | Promise<unknown[]>) {
  return {
    execute: vi.fn(async (query: { queryChunks?: Array<{ value?: string[] }> }) => {
      const sqlText = (query.queryChunks ?? []).flatMap((c) => c.value ?? []).join(" ");
      return { rows: await queryHandler(sqlText) };
    }),
  } as unknown as Parameters<typeof runSessionLogsRetention>[0];
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("disk retention config precedence and disable semantics", () => {
  it("applies DB > PAPERWORK_* > PAPERCLIP_* > default precedence and treats 0/off as disabled", () => {
    const env = {
      PAPERWORK_SESSION_LOG_RETENTION_DAYS: "45",
      PAPERCLIP_SESSION_LOG_RETENTION_DAYS: "90",
      PAPERCLIP_RUN_LOG_RETENTION_DAYS: "off",
      PAPERWORK_WORK_CLONE_RETENTION_HOURS: "bad-int",
    } as unknown as NodeJS.ProcessEnv;

    const effective = resolveEffectiveDiskRetentionPolicyFromSettings(
      { sessionLogRetentionDays: 15, dbDumpKeep: 0, quarantineGraceDays: 0 },
      env,
    );

    expect(effective.sessionLogRetentionDays.value).toBe(15);
    expect(effective.sessionLogRetentionDays.source).toBe("db");
    expect(effective.sessionLogRetentionDays.envKey).toBe("PAPERWORK_SESSION_LOG_RETENTION_DAYS");
    expect(effective.sessionLogRetentionDays.envValue).toBe(45);
    expect(effective.runLogRetentionDays.value).toBe(0);
    expect(effective.runLogRetentionDays.source).toBe("env_paperclip");
    expect(effective.workCloneRetentionHours.value).toBe(72);
    expect(effective.workCloneRetentionHours.source).toBe("default");
    expect(effective.includeSharedCliSessions.value).toBe(false);
    expect(effective.dbDumpKeep.value).toBe(0);
    expect(effective.dbDumpKeep.source).toBe("db");
    expect(effective.quarantineGraceDays?.value).toBe(0);
    expect(effective.quarantineGraceDays?.source).toBe("db");
  });
});

describe("session_logs and run_logs safety policies", () => {
  it("excludes personal ~/.codex and ~/.pi/agent when includeSharedCliSessions=false, and includes them when true", async () => {
    const root = await makeTempDir("pw-sess-own-");
    const homeDir = path.join(root, "home");
    const paperworkHome = path.join(homeDir, ".paperwork");
    const instanceRoot = path.join(paperworkHome, "instances", "default");
    const managedSession = path.join(homeDir, ".pi", "paperclips", "old-managed.jsonl");
    const personalCodex = path.join(homeDir, ".codex", "sessions", "personal.jsonl");
    const personalPi = path.join(homeDir, ".pi", "agent", "sessions", "personal-pi.jsonl");
    await writeAgedFile(managedSession, "managed", 40);
    await writeAgedFile(personalCodex, "codex", 40);
    await writeAgedFile(personalPi, "pi-agent", 40);

    const db = makeMockDb(() => []);
    const env = { HOME: homeDir, PAPERWORK_HOME: paperworkHome } as NodeJS.ProcessEnv;

    const safePolicy = resolveEffectiveDiskRetentionPolicyFromSettings({ includeSharedCliSessions: false }, env);
    const safeReport = await runSessionLogsRetention(db, safePolicy, { dryRun: false, env, instanceRoot });
    expect(safeReport.deletedFiles).toBe(1);
    await expect(fs.stat(managedSession)).rejects.toThrow();
    await expect(fs.stat(personalCodex)).resolves.toBeDefined();
    await expect(fs.stat(personalPi)).resolves.toBeDefined();

    const optInPolicy = resolveEffectiveDiskRetentionPolicyFromSettings({ includeSharedCliSessions: true }, env);
    const optInReport = await runSessionLogsRetention(db, optInPolicy, { dryRun: false, env, instanceRoot });
    expect(optInReport.deletedFiles).toBe(2);
    await expect(fs.stat(personalCodex)).rejects.toThrow();
    await expect(fs.stat(personalPi)).rejects.toThrow();
  });

  it("refuses symlinks pointing outside root and protects active DB sessions", async () => {
    const root = await makeTempDir("pw-sess-guard-");
    const sessionsDir = path.join(root, "pi-paperclips");
    const outsideTarget = path.join(root, "outside-secret.jsonl");
    const activeId = "11111111-2222-3333-4444-555555555555";
    const activeFile = path.join(sessionsDir, `2026-01-01-${activeId}.jsonl`);
    const staleFile = path.join(sessionsDir, "2026-01-01-stale.jsonl");
    await writeAgedFile(outsideTarget, "do-not-delete", 60);
    await writeAgedFile(activeFile, "active", 60);
    await writeAgedFile(staleFile, "stale", 60);
    await fs.symlink(outsideTarget, path.join(sessionsDir, "escape.jsonl"));

    const db = makeMockDb((sql) => {
      if (sql.includes("FROM heartbeat_runs")) return [{ agent_id: null, session_id_before: activeId, session_id_after: null }];
      return [];
    });
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({});
    const report = await runSessionLogsRetention(db, policy, { dryRun: false, roots: [sessionsDir] });

    expect(report.deletedFiles).toBe(1);
    expect(report.skippedProtected).toBe(2);
    await expect(fs.stat(outsideTarget)).resolves.toBeDefined();
    await expect(fs.stat(activeFile)).resolves.toBeDefined();
  });

  it("fails closed when DB guard query fails and protects active run logs", async () => {
    const root = await makeTempDir("pw-runlogs-");
    const runLogBase = path.join(root, "data", "run-logs");
    const activeRunId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const activePath = path.join(runLogBase, "c1", "a1", `${activeRunId}.ndjson`);
    const stalePath = path.join(runLogBase, "c1", "a1", "old-run.ndjson.gz");
    await writeAgedFile(activePath, "active-log", 30);
    await writeAgedFile(stalePath, "stale-log", 30);

    const failingDb = { execute: vi.fn().mockRejectedValue(new Error("pg down")) } as never;
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({});
    const failed = await runRunLogsRetention(failingDb, policy, { dryRun: false, runLogBaseDir: runLogBase });
    expect(failed.skippedReason).toBe("db_guard_failed");
    expect(failed.deletedFiles).toBe(0);

    const okDb = makeMockDb(() => [{ id: activeRunId, log_ref: `c1/a1/${activeRunId}.ndjson` }]);
    const ok = await runRunLogsRetention(okDb, policy, { dryRun: false, runLogBaseDir: runLogBase });
    expect(ok.deletedFiles).toBe(1);
    expect(ok.skippedProtected).toBe(1);
    await expect(fs.stat(activePath)).resolves.toBeDefined();
  });
});

describe("db_dumps policy", () => {
  it("skips when backup is active or .partial exists, and keeps newest valid non-empty dumps", async () => {
    const backupDir = await makeTempDir("pw-db-dumps-");
    const newestValid = path.join(backupDir, "paperwork-20260120-000000.sql.gz");
    const olderValid = path.join(backupDir, "paperwork-20260110-000000.sql.gz");
    const zeroByte = path.join(backupDir, "paperwork-20260125-000000.sql.gz");
    await writeAgedFile(newestValid, "valid-newest", 5);
    await writeAgedFile(olderValid, "valid-older", 10);
    await writeAgedFile(zeroByte, "", 1);

    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({ dbDumpKeep: 1 });
    const db = makeMockDb(() => []);

    const activeSkip = await runDbDumpsRetention(db, policy, {
      dryRun: false,
      backupDir,
      isBackupActive: async () => true,
    });
    expect(activeSkip.skippedReason).toBe("backup_in_flight");

    await fs.writeFile(path.join(backupDir, "paperwork-inprogress.sql.gz.partial"), "x");
    const partialSkip = await runDbDumpsRetention(db, policy, {
      dryRun: false,
      backupDir,
      isBackupActive: async () => false,
    });
    expect(partialSkip.skippedReason).toBe("backup_in_flight");
    await fs.unlink(path.join(backupDir, "paperwork-inprogress.sql.gz.partial"));

    const pruned = await runDbDumpsRetention(db, policy, {
      dryRun: false,
      backupDir,
      isBackupActive: async () => false,
    });
    expect(pruned.deletedFiles).toBe(1);
    expect(pruned.skippedProtected).toBe(1);
    await expect(fs.stat(newestValid)).resolves.toBeDefined();
    await expect(fs.stat(olderValid)).rejects.toThrow();
  });
});
