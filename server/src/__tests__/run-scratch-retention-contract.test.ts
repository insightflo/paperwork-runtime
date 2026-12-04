import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBuildScratchRetention } from "../services/disk-retention/build-scratch.js";
import { resolveEffectiveDiskRetentionPolicyFromSettings } from "../services/disk-retention/config.js";
import { resetDiskRetentionRunStateForTests, runDiskRetentionSweep } from "../services/disk-retention/index.js";
import { ensureManagedRunScratchDir } from "../services/disk-retention/run-scratch.js";
import { getDiskStorageBreakdown, resetStorageBreakdownCacheForTests } from "../services/disk-retention/storage-breakdown.js";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function agePath(targetPath: string, targetDate: Date): Promise<void> {
  await fs.utimes(targetPath, targetDate, targetDate);
}

function makeMockDb(handler: (sqlText: string) => unknown[]) {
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
  resetStorageBreakdownCacheForTests();
  while (tempRoots.length > 0) {
    await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("run-scratch retention & 2-stage quarantine contract", () => {
  it("quarantines and purges completed run1 scratch while preserving active run2 and permanent agent workspace", async () => {
    const instanceRoot = await makeTempDir("pw-run-scratch-ret-");
    const companyId = randomUUID();
    const agentId = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();

    // Permanent agent workspace (.agents/skills + AGENTS.md)
    const agentHome = path.join(instanceRoot, "workspaces", agentId);
    const skillFile = path.join(agentHome, ".agents", "skills", "research.md");
    const agentsMd = path.join(agentHome, "AGENTS.md");
    await fs.mkdir(path.dirname(skillFile), { recursive: true });
    await fs.writeFile(skillFile, "# skill\n", "utf8");
    await fs.writeFile(agentsMd, "# AGENTS\n", "utf8");

    // Two per-run scratch dirs
    const run1Scratch = await ensureManagedRunScratchDir({ companyId, runId: run1Id, instanceRoot });
    const run2Scratch = await ensureManagedRunScratchDir({ companyId, runId: run2Id, instanceRoot });
    const run1Artifact = path.join(run1Scratch, "dist", "bundle.js");
    const run2Artifact = path.join(run2Scratch, "tmp-work", "in-progress.log");
    await fs.mkdir(path.dirname(run1Artifact), { recursive: true });
    await fs.mkdir(path.dirname(run2Artifact), { recursive: true });
    await fs.writeFile(run1Artifact, "console.log('run1');\n", "utf8");
    await fs.writeFile(run2Artifact, "active run2 output\n", "utf8");

    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const createdOld = new Date(t0.getTime() - 10 * 86_400_000);
    for (const p of [agentHome, skillFile, agentsMd, run1Scratch, path.dirname(run1Artifact), run1Artifact, run2Scratch, path.dirname(run2Artifact), run2Artifact]) {
      await agePath(p, createdOld);
    }

    const db = makeMockDb((sqlText) => {
      if (sqlText.includes("FROM companies")) return [{ id: companyId, status: "active" }];
      if (sqlText.includes("FROM agents")) return [{ id: agentId, company_id: companyId, status: "running" }];
      if (sqlText.includes("FROM heartbeat_runs")) return [{ id: run2Id, agent_id: agentId, company_id: companyId }];
      return [];
    });

    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({
      buildScratchRetentionDays: 3,
      agentWorkspaceRetentionDays: 30,
      quarantineGraceDays: 7,
    });

    // Sweep 1 at T + 4d: run1 quarantined, run2 & agentHome preserved
    const sweep1 = await runDiskRetentionSweep(db, {
      dryRun: false,
      now: new Date(t0.getTime() + 4 * 86_400_000),
      policy,
      policies: ["build_scratch", "agent_workspaces"],
      buildScratchOpts: { instanceRoot },
      agentWorkspacesOpts: { instanceRoot },
    });
    const bsReport1 = sweep1.policies.find((p) => p.policy === "build_scratch")!;
    expect(bsReport1.quarantinedFiles).toBe(1);
    expect(bsReport1.deletedFiles).toBe(0);
    expect(bsReport1.skippedProtected).toBeGreaterThanOrEqual(1);
    await expect(fs.stat(run1Scratch)).rejects.toThrow();
    await expect(fs.stat(run2Artifact)).resolves.toBeDefined();
    await expect(fs.stat(skillFile)).resolves.toBeDefined();
    await expect(fs.stat(agentsMd)).resolves.toBeDefined();

    const quarantineDayDir = path.join(instanceRoot, "data", "quarantine", "2026-12-05", "build_scratch");
    const qEntries = await fs.readdir(quarantineDayDir);
    const payloadName = qEntries.find((name) => !name.endsWith(".quarantine.json"));
    expect(payloadName).toBeDefined();
    await expect(fs.stat(path.join(quarantineDayDir, payloadName!, "dist", "bundle.js"))).resolves.toBeDefined();

    // Sweep 2 at T + 12d (past 7d quarantine grace): quarantined run1 purged, run2 & agentHome preserved
    const sweep2 = await runDiskRetentionSweep(db, {
      dryRun: false,
      now: new Date(t0.getTime() + 12 * 86_400_000),
      policy,
      policies: ["build_scratch", "agent_workspaces"],
      buildScratchOpts: { instanceRoot },
      agentWorkspacesOpts: { instanceRoot },
    });
    expect(sweep2.totals.deletedFiles).toBeGreaterThanOrEqual(1);
    await expect(fs.stat(path.join(quarantineDayDir, payloadName!))).rejects.toThrow();
    await expect(fs.stat(path.join(quarantineDayDir, `${payloadName!}.quarantine.json`))).rejects.toThrow();
    await expect(fs.stat(run2Artifact)).resolves.toBeDefined();
    await expect(fs.stat(skillFile)).resolves.toBeDefined();
    await expect(fs.stat(agentsMd)).resolves.toBeDefined();
  });

  it("protects run scratch dir when nested descendant has a recent write inside 1h grace window", async () => {
    const instanceRoot = await makeTempDir("pw-run-scratch-nested-");
    const companyId = randomUUID();
    const runId = randomUUID();
    const runScratch = await ensureManagedRunScratchDir({ companyId, runId, instanceRoot });
    const nestedFile = path.join(runScratch, "nested", "deep", "out.bin");
    await fs.mkdir(path.dirname(nestedFile), { recursive: true });
    await fs.writeFile(nestedFile, "fresh-bytes", "utf8");

    const now = new Date("2026-12-04T12:00:00.000Z");
    const tenDaysAgo = new Date(now.getTime() - 10 * 86_400_000);
    const tenMinsAgo = new Date(now.getTime() - 10 * 60_000);
    await agePath(runScratch, tenDaysAgo);
    await agePath(path.join(runScratch, "nested"), tenDaysAgo);
    await agePath(path.join(runScratch, "nested", "deep"), tenDaysAgo);
    await agePath(nestedFile, tenMinsAgo);

    const db = makeMockDb(() => []);
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({ buildScratchRetentionDays: 3 });
    const report = await runBuildScratchRetention(db, policy, { dryRun: false, now, instanceRoot });

    expect(report.skippedProtected).toBe(1);
    expect(report.quarantinedFiles).toBe(0);
    expect(report.deletedFiles).toBe(0);
    await expect(fs.stat(nestedFile)).resolves.toBeDefined();
  });

  it("fails closed when heartbeat_runs DB guard query throws", async () => {
    const instanceRoot = await makeTempDir("pw-run-scratch-dbfail-");
    const companyId = randomUUID();
    const runId = randomUUID();
    const runScratch = await ensureManagedRunScratchDir({ companyId, runId, instanceRoot });
    const oldFile = path.join(runScratch, "stale.bin");
    await fs.writeFile(oldFile, "old", "utf8");
    const oldDate = new Date(Date.now() - 10 * 86_400_000);
    await agePath(oldFile, oldDate);
    await agePath(runScratch, oldDate);

    const failingDb = { execute: vi.fn().mockRejectedValue(new Error("pg connection lost")) } as never;
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({ buildScratchRetentionDays: 3 });
    const report = await runBuildScratchRetention(failingDb, policy, { dryRun: false, instanceRoot });

    expect(report.skippedReason).toBe("db_guard_failed");
    expect(report.quarantinedFiles ?? 0).toBe(0);
    expect(report.deletedFiles).toBe(0);
    expect(report.errors[0]).toContain("pg connection lost");
    await expect(fs.stat(oldFile)).resolves.toBeDefined();
  });

  it("accounts companies/<id>/scratch/runs/<runId> under build_scratch in storage breakdown", async () => {
    const instanceRoot = await makeTempDir("pw-run-scratch-breakdown-");
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    const runScratch = await ensureManagedRunScratchDir({ companyId, runId, instanceRoot });
    await fs.writeFile(path.join(runScratch, "artifact.bin"), Buffer.alloc(4096, "a"));
    const agentHome = path.join(instanceRoot, "workspaces", agentId);
    await fs.mkdir(agentHome, { recursive: true });
    await fs.writeFile(path.join(agentHome, "AGENTS.md"), "12345", "utf8");

    const db = makeMockDb(() => []);
    const breakdown = await getDiskStorageBreakdown(db, {
      forceRefresh: true,
      instanceRoot,
      policy: resolveEffectiveDiskRetentionPolicyFromSettings({}),
    });
    const scratchClass = breakdown.classes.find((c) => c.classId === "build_scratch")!;
    const agentClass = breakdown.classes.find((c) => c.classId === "agent_workspaces")!;

    expect(scratchClass.fileCount).toBe(1);
    expect(scratchClass.logicalBytes).toBe(4096);
    expect(agentClass.fileCount).toBe(1);
    expect(agentClass.logicalBytes).toBe(5);
  });
});
