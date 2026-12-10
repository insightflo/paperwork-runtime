import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  companies, createDb, srbDeliveryLog, srbLinks, toolAuditLog, toolDefinitions, worktreeAuditLog,
} from "@paperwork/db";
import { createAuditLogCleanupJob, runAuditLogCleanupOnce } from "../services/audit-log-cleanup.js";
import { resolveHeartbeatRunArchiveConfig } from "../services/heartbeat-run-archive.js";
import { resolveRunOutputRetentionJobConfig } from "../services/heartbeat-run-output-retention-shared.js";
import { writeAtomicLogArchive } from "../services/log-archive-config.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-11T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const execFileAsync = promisify(execFile);

let db: ReturnType<typeof createDb>;
let tempPg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let tempDir: string;
const companyId = randomUUID();
const toolId = randomUUID();
const linkId = randomUUID();

async function seedAuditRows(createdAt: Date, tag: string) {
  const wtId = randomUUID();
  const toolLogId = randomUUID();
  const srbId = randomUUID();
  await db.insert(worktreeAuditLog).values({
    id: wtId, companyId, action: `action-${tag}`, result: "allowed", contextHash: `ctx-${tag}`, createdAt,
  });
  await db.insert(toolAuditLog).values({
    id: toolLogId, toolId, companyId, argsHash: `args-${tag}`, result: "allowed", createdAt,
  });
  await db.insert(srbDeliveryLog).values({
    id: srbId, linkId, event: `evt-${tag}`, payloadHash: `hash-${tag}`,
    payloadJson: { tag }, status: "delivered", createdAt, updatedAt: createdAt,
  });
  return { wtId, toolLogId, srbId };
}

beforeAll(async () => {
  tempPg = await startEmbeddedPostgresTestDatabase("audit-log-archive-w14-");
  db = createDb(tempPg.connectionString);
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pw-audit-archive-"));

  await db.insert(companies).values({ id: companyId, name: "Audit Archive Co", issuePrefix: "AUD" });
  await db.insert(toolDefinitions).values({ id: toolId, companyId, name: "audit-tool", adapterType: "http" });
  await db.insert(srbLinks).values({
    id: linkId, localCompanyId: companyId, remoteCompanyId: "remote-1", direction: "outbound", createdBy: "test",
  });
}, 60_000);

beforeEach(async () => {
  await db.delete(worktreeAuditLog);
  await db.delete(toolAuditLog);
  await db.delete(srbDeliveryLog);
});

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await tempPg?.cleanup();
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
});

describe("W14-T1-S1B audit log archive-before-delete & env wiring", () => {
  it("(a) skips all deletes and no-ops job.start() when cleanup is disabled", async () => {
    const oldRows = await seedAuditRows(daysAgo(200), "disabled");
    const env = { PAPERWORK_AUDIT_LOG_CLEANUP_ENABLED: "false" };

    const res = await runAuditLogCleanupOnce(db, { now: NOW, env });
    expect(res).toEqual({
      skipped: true, worktreeAuditLogDeleted: 0, toolAuditLogDeleted: 0,
      srbDeliveryLogDeleted: 0, archiveFiles: [], prunedArchiveFiles: 0,
    });

    const job = createAuditLogCleanupJob(db, { env, now: () => NOW });
    job.start();
    await job.drain();
    job.stop();

    expect(await db.select().from(worktreeAuditLog).where(eq(worktreeAuditLog.id, oldRows.wtId))).toHaveLength(1);
    expect(await db.select().from(toolAuditLog).where(eq(toolAuditLog.id, oldRows.toolLogId))).toHaveLength(1);
    expect(await db.select().from(srbDeliveryLog).where(eq(srbDeliveryLog.id, oldRows.srbId))).toHaveLength(1);
  });

  it("(b) applies custom per-table TTL overrides while preserving newer rows", async () => {
    const oldRows = await seedAuditRows(daysAgo(20), "old-20d");
    const midRows = await seedAuditRows(daysAgo(12), "mid-12d");
    const freshRows = await seedAuditRows(daysAgo(2), "fresh-2d");

    const res = await runAuditLogCleanupOnce(db, {
      now: NOW,
      env: {
        PAPERWORK_AUDIT_LOG_WORKTREE_TTL_DAYS: "10",
        PAPERWORK_AUDIT_LOG_TOOL_TTL_DAYS: "15",
        PAPERWORK_AUDIT_LOG_SRB_TTL_DAYS: "5",
      },
    });
    expect(res).toMatchObject({
      skipped: false, worktreeAuditLogDeleted: 2, toolAuditLogDeleted: 1, srbDeliveryLogDeleted: 2,
    });

    expect(await db.select().from(worktreeAuditLog)).toHaveLength(1);
    expect((await db.select().from(worktreeAuditLog))[0]!.id).toBe(freshRows.wtId);
    expect((await db.select().from(toolAuditLog)).map((r) => r.id).sort()).toEqual([freshRows.toolLogId, midRows.toolLogId].sort());
    expect((await db.select().from(srbDeliveryLog)).map((r) => r.id)).toEqual([freshRows.srbId]);
    expect(oldRows.wtId).not.toBe(freshRows.wtId);
  });

  it("(c) writes lossless .ndjson.gz + valid .sha256 before deleting rows and prunes expired archives", async () => {
    const archiveDir = path.join(tempDir, "archive-ok");
    const expired = await writeAtomicLogArchive({
      archiveDir, filenameBase: "audit-worktree_audit-2026-01-01-deadbeef", payload: '{"old":true}\n', compress: true,
    });
    const staleMtime = daysAgo(45);
    await fs.utimes(expired.archivePath, staleMtime, staleMtime);
    await fs.utimes(expired.checksumPath, staleMtime, staleMtime);

    const oldRows = await seedAuditRows(daysAgo(120), "to-archive");
    const freshRows = await seedAuditRows(daysAgo(5), "keep-fresh");

    const res = await runAuditLogCleanupOnce(db, {
      now: NOW,
      env: {
        PAPERWORK_AUDIT_LOG_ARCHIVE_ENABLED: "true",
        PAPERWORK_AUDIT_LOG_ARCHIVE_DIR: archiveDir,
        PAPERWORK_LOG_ARCHIVE_COMPRESS: "true",
        PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS: "30",
      },
    });

    expect(res).toMatchObject({
      skipped: false, worktreeAuditLogDeleted: 1, toolAuditLogDeleted: 1, srbDeliveryLogDeleted: 1,
    });
    expect(res.archiveFiles).toHaveLength(3);
    expect(res.prunedArchiveFiles).toBe(2);

    const kindsSeen = new Set<string>();
    for (const file of res.archiveFiles) {
      expect(file.archivePath.endsWith(".ndjson.gz")).toBe(true);
      const gzBytes = await fs.readFile(file.archivePath);
      const actualSha = createHash("sha256").update(gzBytes).digest("hex");
      expect(file.sha256).toBe(actualSha);
      expect(await fs.readFile(file.checksumPath, "utf8")).toBe(`${actualSha}  ${path.basename(file.archivePath)}\n`);
      const parsed = gunzipSync(gzBytes).toString("utf8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; data: Record<string, unknown> });
      expect(parsed).toHaveLength(1);
      kindsSeen.add(parsed[0]!.kind);
      if (parsed[0]!.kind === "worktree_audit") expect(parsed[0]!.data).toMatchObject({ id: oldRows.wtId, action: "action-to-archive" });
      if (parsed[0]!.kind === "tool_audit") expect(parsed[0]!.data).toMatchObject({ id: oldRows.toolLogId, argsHash: "args-to-archive" });
      if (parsed[0]!.kind === "srb_delivery") expect(parsed[0]!.data).toMatchObject({ id: oldRows.srbId, payloadJson: { tag: "to-archive" } });
    }
    expect([...kindsSeen].sort()).toEqual(["srb_delivery", "tool_audit", "worktree_audit"]);

    const remainingDir = await fs.readdir(archiveDir);
    expect(remainingDir).not.toContain(path.basename(expired.archivePath));
    expect((await db.select().from(worktreeAuditLog)).map((r) => r.id)).toEqual([freshRows.wtId]);
    expect((await db.select().from(toolAuditLog)).map((r) => r.id)).toEqual([freshRows.toolLogId]);
    expect((await db.select().from(srbDeliveryLog)).map((r) => r.id)).toEqual([freshRows.srbId]);
  });

  it("(d) aborts deletion (0 rows deleted) when archive writer throws", async () => {
    const oldRows = await seedAuditRows(daysAgo(120), "must-survive");
    await expect(
      runAuditLogCleanupOnce(db, {
        now: NOW,
        config: { archiveEnabled: true, archiveDir: path.join(tempDir, "fail") },
        writeArchive: async () => { throw new Error("simulated archive write failure"); },
      }),
    ).rejects.toThrow("simulated archive write failure");

    expect(await db.select().from(worktreeAuditLog).where(eq(worktreeAuditLog.id, oldRows.wtId))).toHaveLength(1);
    expect(await db.select().from(toolAuditLog).where(eq(toolAuditLog.id, oldRows.toolLogId))).toHaveLength(1);
    expect(await db.select().from(srbDeliveryLog).where(eq(srbDeliveryLog.id, oldRows.srbId))).toHaveLength(1);
  });

  it("(e) wires heartbeat/output retention env overrides and keeps write-chokepoint guard green", async () => {
    const hb = resolveHeartbeatRunArchiveConfig({
      PAPERWORK_LOG_ARCHIVE_DIR: "/tmp/unified-arch",
      PAPERWORK_LOG_ARCHIVE_COMPRESS: "false",
      PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS: "14",
      PAPERWORK_HEARTBEAT_ARCHIVE_INTERVAL_MS: "120000",
      PAPERWORK_HEARTBEAT_ARCHIVE_INITIAL_DELAY_MS: "5000",
    });
    expect(hb).toMatchObject({
      enabled: false,
      archiveDir: path.join(path.resolve("/tmp/unified-arch"), "heartbeat-runs"),
      compress: false,
      archiveRetentionDays: 14,
      intervalMs: 120_000,
      initialDelayMs: 5_000,
    });

    const out = resolveRunOutputRetentionJobConfig({
      env: {
        PAPERWORK_RUN_OUTPUT_RETENTION_DAYS: "21",
        PAPERCLIP_RUN_OUTPUT_RETENTION_DAYS: "3",
        PAPERWORK_RUN_OUTPUT_RETENTION_INTERVAL_MS: "7200000",
      },
    });
    expect(out).toMatchObject({ setting: { enabled: true, days: 21 }, intervalMs: 7_200_000 });

    const scriptPath = path.join(REPO_ROOT, "scripts/check-run-status-write-chokepoint.mjs");
    const { stdout } = await execFileAsync(process.execPath, [scriptPath], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(stdout).toContain("Run-status write chokepoint OK");
  }, 30_000);
});
