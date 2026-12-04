import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBuildScratchRetention } from "../services/disk-retention/build-scratch.js";
import { resolveEffectiveDiskRetentionPolicyFromSettings } from "../services/disk-retention/config.js";
import { resetDiskRetentionRunStateForTests, runDiskRetentionSweep } from "../services/disk-retention/index.js";
import { ensureManagedRunScratchDir, resolveManagedRunScratchDir } from "../services/disk-retention/run-scratch.js";

const tempRoots: string[] = [];
const lockedPaths: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function agePath(targetPath: string, ageDays: number): Promise<void> {
  const mtime = new Date(Date.now() - ageDays * 86_400_000);
  await fs.utimes(targetPath, mtime, mtime);
}

function makeMockDb(handler: (sqlText: string) => unknown[] = () => []) {
  return {
    execute: vi.fn(async (query: { queryChunks?: Array<{ value?: string[] }> }) => {
      const sqlText = (query.queryChunks ?? []).flatMap((c) => c.value ?? []).join(" ");
      return { rows: handler(sqlText) };
    }),
  } as never;
}

afterEach(async () => {
  vi.restoreAllMocks();
  resetDiskRetentionRunStateForTests();
  while (lockedPaths.length > 0) {
    await fs.chmod(lockedPaths.pop()!, 0o700).catch(() => undefined);
  }
  while (tempRoots.length > 0) {
    await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("run-scratch safety, containment & EACCES resilience contracts", () => {
  it("rejects traversal, non-UUIDs, NUL bytes, and empty strings before touching the filesystem", async () => {
    const instanceRoot = await makeTempDir("pw-scratch-uuid-");
    const validId = randomUUID();
    const invalidInputs = ["../escape", "company/../../etc", "not-a-uuid", `${validId}\0`, "", "   "];

    for (const bad of invalidInputs) {
      expect(() => resolveManagedRunScratchDir({ companyId: bad, runId: validId, instanceRoot })).toThrow();
      expect(() => resolveManagedRunScratchDir({ companyId: validId, runId: bad, instanceRoot })).toThrow();
      await expect(ensureManagedRunScratchDir({ companyId: bad, runId: validId, instanceRoot })).rejects.toThrow();
      await expect(ensureManagedRunScratchDir({ companyId: validId, runId: bad, instanceRoot })).rejects.toThrow();
    }
  });

  it("defends against symlinks at companies/<id>/scratch, scratch/runs, and scratch/runs/<runId>", async () => {
    const instanceRoot = await makeTempDir("pw-scratch-sym-");
    const outsideTarget = await makeTempDir("pw-scratch-outside-");
    const secretFile = path.join(outsideTarget, "secret.txt");
    await fs.writeFile(secretFile, "preserve-me", "utf8");
    await agePath(secretFile, 30);

    const c1 = randomUUID();
    const c2 = randomUUID();
    const c3 = randomUUID();
    const r1 = randomUUID();
    const r2 = randomUUID();
    const r3 = randomUUID();

    // 1. Symlink at companies/<c1>/scratch
    await fs.mkdir(path.join(instanceRoot, "companies", c1), { recursive: true });
    await fs.symlink(outsideTarget, path.join(instanceRoot, "companies", c1, "scratch"));
    await expect(ensureManagedRunScratchDir({ companyId: c1, runId: r1, instanceRoot })).rejects.toThrow();

    // 2. Symlink at companies/<c2>/scratch/runs
    await fs.mkdir(path.join(instanceRoot, "companies", c2, "scratch"), { recursive: true });
    await fs.symlink(outsideTarget, path.join(instanceRoot, "companies", c2, "scratch", "runs"));
    await expect(ensureManagedRunScratchDir({ companyId: c2, runId: r2, instanceRoot })).rejects.toThrow();

    // 3. Symlink at companies/<c3>/scratch/runs/<r3>
    await fs.mkdir(path.join(instanceRoot, "companies", c3, "scratch", "runs"), { recursive: true });
    await fs.symlink(outsideTarget, path.join(instanceRoot, "companies", c3, "scratch", "runs", r3));
    await expect(ensureManagedRunScratchDir({ companyId: c3, runId: r3, instanceRoot })).rejects.toThrow();

    const db = makeMockDb();
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({ buildScratchRetentionDays: 3 });
    const report = await runBuildScratchRetention(db, policy, { dryRun: false, instanceRoot });

    expect(report.skippedProtected).toBeGreaterThanOrEqual(3);
    expect(report.quarantinedFiles).toBe(0);
    expect(report.deletedFiles).toBe(0);
    expect(await fs.readFile(secretFile, "utf8")).toBe("preserve-me");
  });

  it("handles EACCES non-fatally during build_scratch sweep and quarantine purge while sweeping siblings", async () => {
    const instanceRoot = await makeTempDir("pw-scratch-eacces-");
    const companyId = randomUUID();
    const lockedRunId = randomUUID();
    const siblingRunId = randomUUID();

    const lockedRunDir = await ensureManagedRunScratchDir({ companyId, runId: lockedRunId, instanceRoot });
    const siblingRunDir = await ensureManagedRunScratchDir({ companyId, runId: siblingRunId, instanceRoot });
    const lockedSubdir = path.join(lockedRunDir, "locked-sub");
    await fs.mkdir(lockedSubdir, { recursive: true });
    await fs.writeFile(path.join(lockedSubdir, "secret.bin"), "locked", "utf8");
    await fs.writeFile(path.join(siblingRunDir, "old.bin"), "sibling-data", "utf8");

    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const aged = new Date(t0.getTime() - 10 * 86_400_000);
    for (const p of [lockedRunDir, lockedSubdir, siblingRunDir, path.join(siblingRunDir, "old.bin")]) {
      await fs.utimes(p, aged, aged);
    }

    await fs.chmod(lockedSubdir, 0o000);
    lockedPaths.push(lockedSubdir);

    const db = makeMockDb();
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({
      buildScratchRetentionDays: 3,
      quarantineGraceDays: 7,
    });
    const sweep1 = await runDiskRetentionSweep(db, {
      dryRun: false,
      now: new Date(t0.getTime() + 4 * 86_400_000),
      policy,
      policies: ["build_scratch"],
      buildScratchOpts: { instanceRoot },
    });
    const bs = sweep1.policies[0]!;
    expect(bs.permissionDeniedCount).toBeGreaterThanOrEqual(1);
    expect(bs.errorSummary?.permission_denied).toBeGreaterThanOrEqual(1);
    expect(bs.skippedProtected).toBeGreaterThanOrEqual(1);
    expect(bs.quarantinedFiles).toBe(1);
    await expect(fs.stat(lockedRunDir)).resolves.toBeDefined();
    await expect(fs.stat(siblingRunDir)).rejects.toThrow();

    // Plant an expired quarantined bundle whose subdir throws EACCES on purge, plus a clean sibling
    const qDayDir = path.join(instanceRoot, "data", "quarantine", "2026-11-01", "build_scratch");
    const qLocked = path.join(qDayDir, "locked-bundle");
    const qLockedSub = path.join(qLocked, "nested");
    await fs.mkdir(qLockedSub, { recursive: true });
    await fs.writeFile(path.join(qLockedSub, "x.bin"), "x", "utf8");
    await fs.writeFile(
      `${qLocked}.quarantine.json`,
      JSON.stringify({
        schemaVersion: 1,
        originalPath: path.join(instanceRoot, "companies", companyId, "scratch", "runs", randomUUID()),
        classId: "build_scratch",
        quarantinedAt: "2026-11-01T00:00:00.000Z",
        expiresAt: "2026-11-08T00:00:00.000Z",
        entryType: "directory",
        files: 1,
        bytes: 1,
      }),
    );
    await fs.chmod(qLocked, 0o500);
    lockedPaths.push(qLocked);

    const sweep2 = await runDiskRetentionSweep(db, {
      dryRun: false,
      now: new Date(t0.getTime() + 12 * 86_400_000),
      policy,
      policies: ["build_scratch"],
      buildScratchOpts: { instanceRoot },
    });
    expect(sweep2.totals.permissionDeniedCount).toBeGreaterThanOrEqual(2);
    expect(sweep2.totals.deletedFiles).toBeGreaterThanOrEqual(1);
  });

  it("keeps zero unregistered managed-root writers in server/src", async () => {
    const serverSrc = path.resolve(import.meta.dirname, "..");
    const runScratchSrc = await fs.readFile(path.join(serverSrc, "services/disk-retention/run-scratch.ts"), "utf8");
    const wsCtxSrc = await fs.readFile(path.join(serverSrc, "services/heartbeat-run-workspace-context.ts"), "utf8");

    expect(runScratchSrc).toContain('resolveManagedArtifactDir("build_scratch"');
    expect(wsCtxSrc).not.toMatch(/\bresolvePaperclipInstanceRoot\b/);
    expect(wsCtxSrc).not.toMatch(/\bresolveDefault(Storage|Backup|Logs)Dir\b/);
  });
});
