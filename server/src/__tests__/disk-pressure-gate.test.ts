import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EffectiveDiskRetentionPolicy } from "@paperclipai/shared/types/disk-retention";
import { errorHandler } from "../middleware/index.js";
import { healthRoutes } from "../routes/health.js";
import { instanceSettingsRoutes } from "../routes/instance-settings.js";
import {
  createDiskPressureWatcherJob,
  evaluateDiskPressure,
  getHealthDiskPressureSummary,
  measureDiskFilesystemStats,
  resetDiskPressureStateForTests,
} from "../services/disk-retention/disk-pressure.js";
import {
  getDiskStorageBreakdown,
  resetStorageBreakdownCacheForTests,
} from "../services/disk-retention/storage-breakdown.js";

const mockInstanceSettingsService = vi.hoisted(() => ({
  getGeneral: vi.fn(),
  getExperimental: vi.fn(),
  updateGeneral: vi.fn(),
  updateExperimental: vi.fn(),
  listCompanyIds: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockResolvePolicy = vi.hoisted(() => vi.fn());
const mockRunSweep = vi.hoisted(() => vi.fn());
const mockGetRunState = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
  logActivity: mockLogActivity,
}));

vi.mock("../services/disk-retention/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/disk-retention/config.js")>();
  return { ...actual, resolveEffectiveDiskRetentionPolicy: mockResolvePolicy };
});

vi.mock("../services/disk-retention/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/disk-retention/index.js")>();
  return {
    ...actual,
    resolveEffectiveDiskRetentionPolicy: mockResolvePolicy,
    runDiskRetentionSweep: mockRunSweep,
    getDiskRetentionRunState: mockGetRunState,
  };
});

function field<T extends number | boolean>(value: T) {
  return { value, source: "default" as const, dbOverride: null, envKey: null, envValue: null, defaultValue: value };
}

const basePolicy: EffectiveDiskRetentionPolicy = {
  enabled: field(true),
  sessionLogRetentionDays: field(30),
  includeSharedCliSessions: field(false),
  runLogRetentionDays: field(7),
  workCloneRetentionHours: field(72),
  producedWorkMediaRetentionDays: field(14),
  dbDumpKeep: field(1),
  imagegenCacheRetentionHours: field(24),
  agentWorkspaceRetentionDays: field(30),
  buildScratchRetentionDays: field(3),
  serviceLogRetentionDays: field(14),
  serviceLogMaxMb: field(256),
  pressureMonitorEnabled: field(true),
  diskPressureWarnPercent: field(75),
  diskPressureAutoSweepPercent: field(80),
  diskPressureCriticalPercent: field(85),
  pressureCooldownMinutes: field(30),
};

const makeStatfs = (usedPct: number) => vi.fn(async () => ({
  bsize: 4096,
  blocks: 1000,
  bfree: Math.round(1000 * (100 - usedPct) / 100),
  bavail: Math.round(1000 * (100 - usedPct) / 100),
}));

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor as typeof req.actor; next(); });
  app.use("/api/health", healthRoutes({} as never));
  app.use("/api", instanceSettingsRoutes({} as never));
  app.use(errorHandler);
  return app;
}

const adminActor = { type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true };
const tmpDirs: string[] = [];

describe("disk pressure gate and bounded storage breakdown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDiskPressureStateForTests();
    resetStorageBreakdownCacheForTests();
    mockResolvePolicy.mockResolvedValue(basePolicy);
    mockGetRunState.mockReturnValue({ inFlight: false, lastRun: null });
    mockInstanceSettingsService.listCompanyIds.mockResolvedValue(["company-1"]);
    mockInstanceSettingsService.getExperimental.mockResolvedValue({});
    mockInstanceSettingsService.updateGeneral.mockResolvedValue({ id: "default", general: {} });
    mockRunSweep.mockImplementation(async (_db, opts) => ({
      runId: "r1", startedAt: "2026-12-04T00:00:00Z", finishedAt: "2026-12-04T00:00:01Z",
      durationMs: 50, dryRun: Boolean(opts?.dryRun), effectivePolicy: basePolicy, policies: [],
      totals: { candidateFiles: 4, deletedFiles: opts?.dryRun ? 0 : 4, freedBytes: 4096, skippedProtected: 0, errorCount: 0 },
    }));
  });

  afterEach(async () => {
    await Promise.all(tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it("evaluates ok/warn with 2% hysteresis, auto-sweep preview->live with 30m cooldown, and critical escalation", async () => {
    const t0 = new Date("2026-12-04T01:00:00.000Z");
    const db = {} as never;

    const okSnap = await evaluateDiskPressure(db, { now: t0, targetPath: "/tmp", statfs: makeStatfs(74), policy: basePolicy });
    expect(okSnap.level).toBe("ok");
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(getHealthDiskPressureSummary()).toEqual({ level: "ok", physicalUsedPercent: 74, checkedAt: t0.toISOString() });

    await evaluateDiskPressure(db, { now: new Date(t0.getTime() + 60_000), targetPath: "/tmp", statfs: makeStatfs(76), policy: basePolicy });
    await evaluateDiskPressure(db, { now: new Date(t0.getTime() + 120_000), targetPath: "/tmp", statfs: makeStatfs(75.5), policy: basePolicy });
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenLastCalledWith(db, expect.objectContaining({ action: "instance.disk.pressure_warning" }));

    await evaluateDiskPressure(db, { now: new Date(t0.getTime() + 180_000), targetPath: "/tmp", statfs: makeStatfs(72), policy: basePolicy });
    await evaluateDiskPressure(db, { now: new Date(t0.getTime() + 240_000), targetPath: "/tmp", statfs: makeStatfs(76), policy: basePolicy });
    expect(mockLogActivity).toHaveBeenCalledTimes(2);

    const sweepStatfs = vi.fn()
      .mockResolvedValueOnce({ bsize: 4096, blocks: 1000, bfree: 190, bavail: 190 }) // 81% before
      .mockResolvedValueOnce({ bsize: 4096, blocks: 1000, bfree: 220, bavail: 220 }); // 78% after
    await evaluateDiskPressure(db, { now: new Date(t0.getTime() + 300_000), targetPath: "/tmp", statfs: sweepStatfs, policy: basePolicy });
    expect(mockRunSweep).toHaveBeenCalledTimes(2);
    expect(mockRunSweep.mock.calls[0]?.[1]).toMatchObject({ dryRun: true });
    expect(mockRunSweep.mock.calls[1]?.[1]).toMatchObject({ dryRun: false });
    expect(mockLogActivity).toHaveBeenCalledWith(db, expect.objectContaining({ action: "instance.disk.pressure_auto_sweep" }));

    await evaluateDiskPressure(db, { now: new Date(t0.getTime() + 600_000), targetPath: "/tmp", statfs: makeStatfs(81), policy: basePolicy });
    expect(mockRunSweep).toHaveBeenCalledTimes(2);

    await evaluateDiskPressure(db, { now: new Date(t0.getTime() + 2_400_000), targetPath: "/tmp", statfs: makeStatfs(86), policy: basePolicy });
    expect(mockLogActivity).toHaveBeenCalledWith(db, expect.objectContaining({ action: "instance.disk.pressure_critical" }));
    const healthRes = await request(createApp(adminActor)).get("/api/health").expect(200);
    expect(healthRes.body.diskPressure).toMatchObject({ level: "critical", physicalUsedPercent: 86 });
  });

  it("caches storage breakdown for 60s, coalesces single-flight scans, and enforces truncation budget", async () => {
    const instanceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "p113-track-b-"));
    tmpDirs.push(instanceRoot);
    const cacheDir = path.join(instanceRoot, "data", "cache", "imagegen");
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(path.join(cacheDir, "a.png"), Buffer.alloc(1024, 1));
    await fs.writeFile(path.join(cacheDir, "b.png"), Buffer.alloc(2048, 2));

    const statfsMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { bsize: 4096, blocks: 1000, bfree: 250, bavail: 250 };
    });
    const fakeDb = { execute: vi.fn(async () => []) } as never;
    const t0 = new Date("2026-12-04T02:00:00.000Z");

    const [r1, r2] = await Promise.all([
      getDiskStorageBreakdown(fakeDb, { instanceRoot, targetPath: instanceRoot, statfs: statfsMock, now: t0, policy: basePolicy }),
      getDiskStorageBreakdown(fakeDb, { instanceRoot, targetPath: instanceRoot, statfs: statfsMock, now: t0, policy: basePolicy }),
    ]);
    expect(statfsMock).toHaveBeenCalledTimes(1);
    expect(r1.cached).toBe(false);
    expect(r2).toEqual(r1);
    const imgClass = r1.classes.find((c) => c.classId === "imagegen_cache");
    expect(imgClass).toMatchObject({ fileCount: 2, logicalBytes: 3072, truncated: false });

    const cachedRes = await getDiskStorageBreakdown(fakeDb, {
      instanceRoot, targetPath: instanceRoot, statfs: statfsMock, now: new Date(t0.getTime() + 10_000), policy: basePolicy,
    });
    expect(cachedRes.cached).toBe(true);
    expect(statfsMock).toHaveBeenCalledTimes(1);

    const truncatedRes = await getDiskStorageBreakdown(fakeDb, {
      instanceRoot, targetPath: instanceRoot, statfs: statfsMock, forceRefresh: true,
      now: new Date(t0.getTime() + 70_000), maxEntriesPerClass: 1, policy: basePolicy,
    });
    expect(truncatedRes.classes.find((c) => c.classId === "imagegen_cache")?.truncated).toBe(true);
  });

  it("enforces admin auth on GET /storage and rejects inverted pressure thresholds on PATCH with 400", async () => {
    const viewerApp = createApp({ type: "board", userId: "u1", source: "session", isInstanceAdmin: false });
    await request(viewerApp).get("/api/instance/settings/retention/storage").expect(403);

    const adminApp = createApp(adminActor);
    const storageRes = await request(adminApp).get("/api/instance/settings/retention/storage?refresh=1").expect(200);
    expect(storageRes.headers["cache-control"]).toBe("no-store");
    expect(storageRes.body.filesystem.measurementBasis).toBe("statfs_physical");

    await request(adminApp).patch("/api/instance/settings/retention").send({ diskPressureWarnPercent: 82 }).expect(400);
    await request(adminApp).patch("/api/instance/settings/retention").send({ diskPressureAutoSweepPercent: 86 }).expect(400);
    await request(adminApp).patch("/api/instance/settings/retention").send({
      diskPressureWarnPercent: 80, diskPressureAutoSweepPercent: 75,
    }).expect(400);
    expect(mockInstanceSettingsService.updateGeneral).not.toHaveBeenCalled();
  });

  it("walks up on cold-boot ENOENT in statfs and cleanly starts/stops/drains watcher job", async () => {
    const fallbackStatfs = vi.fn(async (target: string) => {
      if (target.includes("missing-child")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      return { bsize: 4096, blocks: 1000, bfree: 500, bavail: 500 };
    });
    const stats = await measureDiskFilesystemStats({
      targetPath: "/tmp/missing-child/instances/default",
      statfs: fallbackStatfs,
    });
    expect(stats.targetPath).toBe("/tmp");
    expect(stats.physicalUsedPercent).toBe(50);

    const job = createDiskPressureWatcherJob({} as never, {
      initialDelayMs: 60_000,
      intervalMs: 60_000,
      evalOpts: { targetPath: "/tmp", statfs: makeStatfs(40), policy: basePolicy },
    });
    job.start();
    const snap = await job.runNow({ targetPath: "/tmp", statfs: makeStatfs(40), policy: basePolicy });
    expect(snap.level).toBe("ok");
    job.stop();
    await job.drain();
  });
});
