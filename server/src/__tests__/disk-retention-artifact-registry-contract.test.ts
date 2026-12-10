import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ARTIFACT_CLASS_REGISTRY } from "@paperwork/shared/disk-retention/artifact-registry";
import { DISK_RETENTION_POLICY_NAMES, diskRetentionPolicyNameSchema } from "@paperwork/shared/validators/disk-retention";
import { resolveArtifactClassRoots } from "../services/disk-retention/artifact-resolver.js";
import { runAgentWorkspacesRetention } from "../services/disk-retention/agent-workspaces.js";
import { runBuildScratchRetention } from "../services/disk-retention/build-scratch.js";
import { resolveEffectiveDiskRetentionPolicyFromSettings } from "../services/disk-retention/config.js";
import { runImagegenCacheRetention } from "../services/disk-retention/imagegen-cache.js";
import { resetDiskRetentionRunStateForTests, runDiskRetentionSweep } from "../services/disk-retention/index.js";

const tempRoots: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function writeAgedFile(filePath: string, content: string, ageMs: number): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  const mtime = new Date(Date.now() - ageMs);
  await fs.utimes(filePath, mtime, mtime);
}

function makeMockDb(handler: (sqlText: string) => unknown[] | Promise<unknown[]>) {
  return {
    execute: vi.fn(async (query: { queryChunks?: Array<{ value?: string[] }> }) => {
      const sqlText = (query.queryChunks ?? []).flatMap((c) => c.value ?? []).join(" ");
      return { rows: await handler(sqlText) };
    }),
  } as never;
}

const MANAGED_ROOT_INFRA_ALLOWLIST: Record<string, string> = {
  "home-paths.ts": "instance_root_primitives",
  "config.ts": "db_dumps+produced_work_media",
  "middleware/logger.ts": "service_log",
  "services/company-instructions.ts": "company_services",
  "services/company-skills.ts": "company_services",
  "services/agent-instructions.ts": "agent_workspaces",
  "services/missions/mission-working-note.ts": "final_deliverables_and_audit",
  "services/log-archive-config.ts": "log_archives",
  "services/run-log-store.ts": "run_logs",
  "services/workspace-operation-log-store.ts": "run_logs",
  "services/workflow/qa-internal-paths.ts": "final_deliverables_and_audit",
};

async function collectTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      out.push(...(await collectTsFiles(full)));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

afterEach(async () => {
  vi.restoreAllMocks();
  resetDiskRetentionRunStateForTests();
  while (tempRoots.length > 0) await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
});

describe("artifact class registry completeness & static writer guard", () => {
  it("registers safetyBoundary, rootResolverKey, resolver handler, and 9-policy sweep dispatch", async () => {
    const db = makeMockDb(() => []);
    for (const def of ARTIFACT_CLASS_REGISTRY) {
      expect(def.safetyBoundary.trim().length).toBeGreaterThan(0);
      expect(def.rootResolverKey).toBe(def.id);
      const roots = await resolveArtifactClassRoots(db, def.id, { instanceRoot: "/tmp/pw-reg-check" });
      expect(Array.isArray(roots)).toBe(true);
      if (def.sweepable) {
        expect(DISK_RETENTION_POLICY_NAMES).toContain(def.id);
        expect(diskRetentionPolicyNameSchema.safeParse(def.id).success).toBe(true);
      }
    }
    const disabled = resolveEffectiveDiskRetentionPolicyFromSettings({
      sessionLogRetentionDays: 0, runLogRetentionDays: 0, workCloneRetentionHours: 0,
      producedWorkMediaRetentionDays: 0, dbDumpKeep: 0, imagegenCacheRetentionHours: 0,
      agentWorkspaceRetentionDays: 0, buildScratchRetentionDays: 0, serviceLogRetentionDays: 0, serviceLogMaxMb: 0,
    });
    const sweep = await runDiskRetentionSweep(db, {
      dryRun: true, policy: disabled, quarantineOpts: { instanceRoot: "/tmp/pw-reg-nonexistent" },
    });
    expect(sweep.policies.map((p) => p.policy)).toEqual([...DISK_RETENTION_POLICY_NAMES]);
  });

  it("blocks unregistered server/src writers constructing paths under managed instance roots", async () => {
    const serverSrc = path.resolve(import.meta.dirname, "..");
    const rootCallRe = /\b(resolvePaperclipInstanceRoot|resolveDefaultStorageDir|resolveDefaultBackupDir|resolveDefaultLogsDir)\s*\(/;
    const violations: string[] = [];
    for (const file of await collectTsFiles(serverSrc)) {
      const rel = path.relative(serverSrc, file).replace(/\\/g, "/");
      if (rel.startsWith("services/disk-retention/") || MANAGED_ROOT_INFRA_ALLOWLIST[rel]) continue;
      const content = await fs.readFile(file, "utf8");
      if (content.includes("resolveManagedArtifactDir") || content.includes("assertRegisteredArtifactClass")) continue;
      const lines = content.split("\n");
      lines.forEach((line, idx) => {
        if (rootCallRe.test(line)) {
          violations.push(`${rel}:${idx + 1} calls managed root helper without resolveManagedArtifactDir()`);
        }
      });
    }
    expect(violations).toEqual([]);
  });
});

describe("Wave 2 sweep policies: imagegen_cache, agent_workspaces, build_scratch & EACCES telemetry", () => {
  it("enforces imagegen_cache 0=disabled, 1h & 24h TTL, primary product & active-run protection", async () => {
    const root = await makeTempDir("pw-imagegen-");
    const cacheDir = path.join(root, "data", "cache", "imagegen");
    const oldCache = path.join(cacheDir, "old-2h.png");
    const olderCache = path.join(cacheDir, "older-30h.png");
    const primaryProduct = path.join(cacheDir, "primary-hero.png");
    const activeRunFile = path.join(cacheDir, "active-run-123", "draft.png");
    await writeAgedFile(oldCache, "2h", 2 * 3600_000);
    await writeAgedFile(olderCache, "30h", 30 * 3600_000);
    await writeAgedFile(primaryProduct, "primary", 48 * 3600_000);
    await writeAgedFile(activeRunFile, "active", 48 * 3600_000);

    const db = makeMockDb((q) => {
      if (q.includes("FROM issue_work_products")) return [{ p1: primaryProduct, p2: null, p3: null }];
      if (q.includes("FROM heartbeat_runs")) return [{ id: "active-run-123", wfid: null }];
      return [];
    });

    const off = await runImagegenCacheRetention(db, resolveEffectiveDiskRetentionPolicyFromSettings({ imagegenCacheRetentionHours: 0 }), { dryRun: false, roots: [cacheDir] });
    expect(off.skippedReason).toBe("disabled");
    await expect(fs.stat(olderCache)).resolves.toBeDefined();

    const dayDefault = await runImagegenCacheRetention(db, resolveEffectiveDiskRetentionPolicyFromSettings({ imagegenCacheRetentionHours: 24 }), { dryRun: false, roots: [cacheDir] });
    expect(dayDefault.deletedFiles).toBe(1);
    await expect(fs.stat(olderCache)).rejects.toThrow();
    await expect(fs.stat(oldCache)).resolves.toBeDefined();

    const oneHour = await runImagegenCacheRetention(db, resolveEffectiveDiskRetentionPolicyFromSettings({ imagegenCacheRetentionHours: 1 }), { dryRun: false, roots: [cacheDir] });
    expect(oneHour.deletedFiles).toBe(1);
    await expect(fs.stat(oldCache)).rejects.toThrow();
    await expect(fs.stat(primaryProduct)).resolves.toBeDefined();
    await expect(fs.stat(activeRunFile)).resolves.toBeDefined();
  });

  it("protects active/paused companies & project_workspaces.cwd in agent_workspaces and fails closed on DB error", async () => {
    const instanceRoot = await makeTempDir("pw-agentws-");
    const activeWs = path.join(instanceRoot, "workspaces", "agent-active");
    const pausedWs = path.join(instanceRoot, "workspaces", "agent-paused");
    const orphanWs = path.join(instanceRoot, "workspaces", "agent-orphan");
    const primaryCwd = path.join(instanceRoot, "workspaces", "agent-primary-cwd");
    for (const dir of [activeWs, pausedWs, orphanWs, primaryCwd]) {
      await writeAgedFile(path.join(dir, "file.txt"), "data", 45 * 86_400_000);
      const old = new Date(Date.now() - 45 * 86_400_000);
      await fs.utimes(dir, old, old);
    }

    const failingDb = { execute: vi.fn().mockRejectedValue(new Error("db down")) } as never;
    const failed = await runAgentWorkspacesRetention(failingDb, resolveEffectiveDiskRetentionPolicyFromSettings({ quarantineGraceDays: 0 }), { dryRun: false, instanceRoot });
    expect(failed.skippedReason).toBe("db_guard_failed");

    const db = makeMockDb((q) => {
      if (q.includes("FROM companies")) return [{ id: "c-act", status: "active" }, { id: "c-pau", status: "paused" }];
      if (q.includes("FROM agents")) return [{ id: "agent-active", company_id: "c-act", status: "idle" }, { id: "agent-paused", company_id: "c-pau", status: "idle" }];
      if (q.includes("FROM project_workspaces")) return [{ cwd: primaryCwd }];
      return [];
    });
    const res = await runAgentWorkspacesRetention(db, resolveEffectiveDiskRetentionPolicyFromSettings({ agentWorkspaceRetentionDays: 30, quarantineGraceDays: 0 }), { dryRun: false, instanceRoot });
    expect(res.deletedFiles).toBe(1);
    expect(res.skippedProtected).toBe(3);
    await expect(fs.stat(activeWs)).resolves.toBeDefined();
    await expect(fs.stat(pausedWs)).resolves.toBeDefined();
    await expect(fs.stat(primaryCwd)).resolves.toBeDefined();
    await expect(fs.stat(orphanWs)).rejects.toThrow();
  });

  it("enforces build_scratch os.tmpdir() guard & 1h grace, and records EACCES telemetry non-fatally", async () => {
    const instanceRoot = await makeTempDir("pw-scratch-");
    const scratchDir = path.join(instanceRoot, "data", "scratch");
    const recentScratch = path.join(scratchDir, "recent.tmp");
    const staleScratch1 = path.join(scratchDir, "stale-eacces.tmp");
    const staleScratch2 = path.join(scratchDir, "stale-ok.tmp");
    await writeAgedFile(recentScratch, "new", 10 * 60_000);
    await writeAgedFile(staleScratch1, "locked", 5 * 86_400_000);
    await writeAgedFile(staleScratch2, "ok", 5 * 86_400_000);

    const origUnlink = fs.unlink.bind(fs);
    vi.spyOn(fs, "unlink").mockImplementation(async (target) => {
      if (String(target).endsWith("stale-eacces.tmp")) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return origUnlink(target);
    });

    const db = makeMockDb(() => []);
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({ buildScratchRetentionDays: 3 });
    const report = await runBuildScratchRetention(db, policy, { dryRun: false, roots: [os.tmpdir(), scratchDir] });
    expect(report.errors.some((e) => e.includes("os.tmpdir()"))).toBe(true);
    expect(report.permissionDeniedCount).toBe(1);
    expect(report.errorSummary?.permission_denied).toBe(1);
    expect(report.samplePermissionDeniedPaths?.length).toBe(1);
    expect(report.deletedFiles).toBe(1);
    await expect(fs.stat(recentScratch)).resolves.toBeDefined();
    await expect(fs.stat(staleScratch2)).rejects.toThrow();
  });
});
