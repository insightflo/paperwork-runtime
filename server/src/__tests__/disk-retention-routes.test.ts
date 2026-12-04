import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { instanceSettingsRoutes } from "../routes/instance-settings.js";
import {
  DiskRetentionAlreadyRunningError,
} from "../services/disk-retention/index.js";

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
const mockGetState = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
  logActivity: mockLogActivity,
}));

vi.mock("../services/disk-retention/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/disk-retention/index.js")>();
  return {
    ...actual,
    resolveEffectiveDiskRetentionPolicy: mockResolvePolicy,
    runDiskRetentionSweep: mockRunSweep,
    getDiskRetentionRunState: mockGetState,
  };
});

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use("/api", instanceSettingsRoutes({} as never));
  app.use(errorHandler);
  return app;
}

const boardAdmin = { type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true };

const sampleEffective = {
  enabled: { value: true, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: true },
  sessionLogRetentionDays: { value: 30, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 30 },
  includeSharedCliSessions: { value: false, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: false },
  runLogRetentionDays: { value: 7, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 7 },
  workCloneRetentionHours: { value: 72, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 72 },
  producedWorkMediaRetentionDays: { value: 14, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 14 },
  dbDumpKeep: { value: 1, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 1 },
  imagegenCacheRetentionHours: { value: 24, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 24 },
  agentWorkspaceRetentionDays: { value: 30, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 30 },
  buildScratchRetentionDays: { value: 3, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 3 },
  serviceLogRetentionDays: { value: 14, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 14 },
  serviceLogMaxMb: { value: 256, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 256 },
  pressureMonitorEnabled: { value: true, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: true },
  diskPressureWarnPercent: { value: 75, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 75 },
  diskPressureAutoSweepPercent: { value: 80, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 80 },
  diskPressureCriticalPercent: { value: 85, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 85 },
  pressureCooldownMinutes: { value: 30, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 30 },
};

describe("instance settings disk retention routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolvePolicy.mockResolvedValue(sampleEffective);
    mockGetState.mockReturnValue({ inFlight: false, lastRun: null });
    mockInstanceSettingsService.listCompanyIds.mockResolvedValue(["company-1"]);
    mockInstanceSettingsService.updateGeneral.mockResolvedValue({
      id: "default",
      general: { censorUsernameInLogs: false, diskRetention: { runLogRetentionDays: 14 } },
    });
    mockRunSweep.mockResolvedValue({
      runId: "run-1",
      startedAt: "2026-12-04T00:00:00.000Z",
      finishedAt: "2026-12-04T00:00:01.000Z",
      durationMs: 1000,
      dryRun: true,
      effectivePolicy: sampleEffective,
      policies: [{ policy: "run_logs", dryRun: true, candidateFiles: 2, deletedFiles: 0, freedBytes: 1024, skippedProtected: 1, errors: [] }],
      totals: { candidateFiles: 2, deletedFiles: 0, freedBytes: 1024, skippedProtected: 1, errorCount: 0 },
    });
  });

  it("forbids non-admin and agent actors on GET/PATCH/POST retention routes", async () => {
    const agentApp = createApp({ type: "agent", agentId: "a1", companyId: "c1", source: "api_key" });
    const viewerApp = createApp({ type: "board", userId: "u1", source: "session", isInstanceAdmin: false });

    await request(agentApp).get("/api/instance/settings/retention").expect(403);
    await request(viewerApp).patch("/api/instance/settings/retention").send({ dbDumpKeep: 3 }).expect(403);
    await request(viewerApp).post("/api/instance/settings/retention/run").send({ dryRun: true }).expect(403);
  });

  it("returns status with Cache-Control: no-store and outOfScope notice", async () => {
    const res = await request(createApp(boardAdmin)).get("/api/instance/settings/retention").expect(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.effective.includeSharedCliSessions.value).toBe(false);
    expect(res.body.outOfScope).toContain("heartbeat_runs_90d_archive_requires_ceo_approval");
  });

  it("patches retention overrides, rejects invalid bounds, and logs activity", async () => {
    const app = createApp(boardAdmin);
    await request(app).patch("/api/instance/settings/retention").send({ dbDumpKeep: -1 }).expect(400);

    const res = await request(app)
      .patch("/api/instance/settings/retention")
      .send({ runLogRetentionDays: 14, includeSharedCliSessions: null })
      .expect(200);
    expect(res.body.effective).toEqual(sampleEffective);
    expect(mockInstanceSettingsService.updateGeneral).toHaveBeenCalledWith({
      diskRetention: { runLogRetentionDays: 14, includeSharedCliSessions: null },
    });
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "instance.settings.retention_updated" }),
    );
  });

  it("defaults POST /run to dryRun: true, logs aggregate counts only, and returns 409 on single-flight conflict", async () => {
    const app = createApp(boardAdmin);
    const runRes = await request(app).post("/api/instance/settings/retention/run").send({}).expect(200);
    expect(mockRunSweep).toHaveBeenCalledWith(expect.anything(), { dryRun: true, policies: undefined });
    expect(runRes.body.totals.freedBytes).toBe(1024);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "instance.settings.retention_run" }),
    );

    mockRunSweep.mockRejectedValueOnce(new DiskRetentionAlreadyRunningError());
    const conflictRes = await request(app)
      .post("/api/instance/settings/retention/run")
      .send({ dryRun: false })
      .expect(409);
    expect(conflictRes.body).toEqual({ error: "disk_retention_already_running" });
  });
});
