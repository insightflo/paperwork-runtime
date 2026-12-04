import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pruneOldBackups } from "@paperclipai/db/backup-rust-client";
import { resolveEffectiveDiskRetentionPolicyFromSettings } from "../services/disk-retention/config.js";
import { runDbDumpsRetention } from "../services/disk-retention/db-dumps.js";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function writeBundle(
  dir: string,
  stem: string,
  primaryExt: string,
  ageDays: number,
  metaContent?: string | null,
): Promise<string[]> {
  const created: string[] = [];
  const suffixes = [primaryExt, ".master.key", ".sha256", ".storage.tar.gz", ".company-skills.tar.gz"];
  const mtime = new Date(Date.now() - ageDays * 86_400_000);
  for (const suffix of suffixes) {
    const filePath = path.join(dir, `${stem}${suffix}`);
    await fs.writeFile(filePath, `payload-${stem}${suffix}`, "utf8");
    await fs.utimes(filePath, mtime, mtime);
    created.push(filePath);
  }
  if (metaContent !== undefined && metaContent !== null) {
    const metaPath = path.join(dir, `${stem}.meta.json`);
    await fs.writeFile(metaPath, metaContent, "utf8");
    await fs.utimes(metaPath, mtime, mtime);
    created.push(metaPath);
  }
  return created;
}

const dailyMeta = (createdAt: string) =>
  JSON.stringify({ schemaVersion: 1, tier: "daily", createdAt, protected: false, source: "scheduled_backup" });

afterEach(async () => {
  while (tempRoots.length > 0) await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
});

describe("tiered DB dump protection and atomic sidecar pruning", () => {
  it("never deletes pre-cutover, pre-migration, rollback, manual, meta.protected, or corrupt-meta bundles in runDbDumpsRetention", async () => {
    const dir = await makeTempDir("pw-dump-tiers-");
    const preCutover = await writeBundle(dir, "paperwork-pre-cutover-20260101T000000Z", ".dump", 60);
    const preMigration = await writeBundle(dir, "paperwork-pre_migration-20260102T000000Z", ".sql.gz", 55);
    const rollback = await writeBundle(dir, "paperwork-rollback-20260103T000000Z", ".dump", 50);
    const manual = await writeBundle(dir, "paperwork-manual-20260104T000000Z", ".sql.gz", 45);
    const metaProtected = await writeBundle(
      dir,
      "paperwork-20260105T000000Z",
      ".sql.gz",
      40,
      JSON.stringify({ schemaVersion: 1, tier: "daily", createdAt: "2026-01-05T00:00:00.000Z", protected: true }),
    );
    const corruptMeta = await writeBundle(dir, "paperwork-20260106T000000Z", ".sql.gz", 35, "{not-valid-json");
    const expiredDaily = await writeBundle(dir, "paperwork-20260110T000000Z", ".sql.gz", 20, dailyMeta("2026-01-10T00:00:00.000Z"));
    const newestDaily = await writeBundle(dir, "paperwork-20260120T000000Z", ".sql.gz", 2, dailyMeta("2026-01-20T00:00:00.000Z"));

    const db = { execute: vi.fn() } as never;
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({ dbDumpKeep: 1 });
    const report = await runDbDumpsRetention(db, policy, {
      dryRun: false,
      backupDir: dir,
      isBackupActive: async () => false,
    });

    expect(report.deletedFiles).toBe(expiredDaily.length);
    expect(report.skippedProtected).toBe(7); // 6 protected tiers + 1 newest daily

    for (const filePath of expiredDaily) {
      await expect(fs.stat(filePath)).rejects.toThrow();
    }
    for (const group of [preCutover, preMigration, rollback, manual, metaProtected, corruptMeta, newestDaily]) {
      for (const filePath of group) {
        await expect(fs.stat(filePath)).resolves.toBeDefined();
      }
    }
  });

  it("applies identical protected-tier preservation and atomic sidecar bundle deletion in pruneOldBackups()", async () => {
    const dir = await makeTempDir("pw-db-prune-tiers-");
    const preCutover = await writeBundle(dir, "paperwork-pre-cutover-20260101T000000Z", ".sql.gz", 40);
    const rollback = await writeBundle(dir, "paperwork-rollback-20260102T000000Z", ".sql.gz", 35);
    const manual = await writeBundle(dir, "paperwork-manual-20260103T000000Z", ".sql.gz", 30);
    const corruptMeta = await writeBundle(dir, "paperwork-20260104T000000Z", ".sql.gz", 25, "{broken");
    const expiredDaily = await writeBundle(dir, "paperwork-20260105T000000Z", ".sql.gz", 15, dailyMeta("2026-01-05T00:00:00.000Z"));
    const newestDaily = await writeBundle(dir, "paperwork-20260120T000000Z", ".sql.gz", 1, dailyMeta("2026-01-20T00:00:00.000Z"));

    const prunedCount = pruneOldBackups(dir, 3, "paperwork", 1);
    expect(prunedCount).toBe(1);

    for (const filePath of expiredDaily) {
      await expect(fs.stat(filePath)).rejects.toThrow();
    }
    for (const group of [preCutover, rollback, manual, corruptMeta, newestDaily]) {
      for (const filePath of group) {
        await expect(fs.stat(filePath)).resolves.toBeDefined();
      }
    }
  });
});
