import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";

const mockAgentService = vi.hoisted(() => ({
  list: vi.fn(),
  getById: vi.fn(),
}));
const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  hasPermission: vi.fn(),
}));
const mockHeartbeatService = vi.hoisted(() => ({
  getRun: vi.fn(),
  listEvents: vi.fn(),
}));
const mockInstanceSettings = vi.hoisted(() => ({
  getGeneral: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => ({}),
  accessService: () => mockAccessService,
  approvalService: () => ({}),
  companySkillService: () => ({}),
  budgetService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  issueApprovalService: () => ({}),
  issueService: () => ({}),
  logActivity: vi.fn(),
  mergeAgentConfig: vi.fn(),
  secretService: () => ({}),
  splitAgentLevelKeys: vi.fn(),
  syncInstructionsBundleConfigFromFilePath: vi.fn(),
  workspaceOperationService: () => ({}),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => mockInstanceSettings,
}));

vi.mock("../adapters/index.js", () => ({
  findServerAdapter: vi.fn(),
  listAdapterModels: vi.fn(),
  listAdapterModelEfforts: vi.fn(),
}));

type Actor = Record<string, unknown>;

const boardActor: Actor = {
  type: "board",
  userId: "user-1",
  companyIds: ["company-1"],
  source: "session",
  isInstanceAdmin: false,
};

function createApp(actor: Actor = boardActor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", agentRoutes({} as any));
  app.use(errorHandler);
  return app;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function getPending(app: express.Express, path: string) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    request(app)
      .get(path)
      .end((err, res) => (err ? reject(err) : resolve(res)));
  });
}

async function flushRoute() {
  for (let index = 0; index < 20; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("perf routes read optimization", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("starts company agent list and actor permission reads together without changing redaction", async () => {
    const listRead = deferred<Array<Record<string, unknown>>>();
    const actorRead = deferred<Record<string, unknown>>();
    const permissionRead = deferred<boolean>();
    mockAgentService.list.mockReturnValue(listRead.promise);
    mockAgentService.getById.mockReturnValue(actorRead.promise);
    mockAccessService.hasPermission.mockReturnValue(permissionRead.promise);

    const agentRow = {
      id: "agent-2",
      companyId: "company-1",
      name: "Worker",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: { token: "hidden" },
      agentConfig: { instructions: "hidden" },
      runtimeConfig: { secret: "hidden" },
      permissions: {},
    };
    const pending = getPending(createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
    }), "/api/companies/company-1/agents");

    await flushRoute();
    expect(mockAgentService.list).toHaveBeenCalledWith("company-1");
    expect(mockAgentService.getById).toHaveBeenCalledWith("agent-1");

    actorRead.resolve({
      id: "agent-1",
      companyId: "company-1",
      permissions: { canCreateAgents: false },
    });
    await flushRoute();
    expect(mockAccessService.hasPermission).toHaveBeenCalledWith(
      "company-1",
      "agent",
      "agent-1",
      "agents:create",
    );

    permissionRead.resolve(false);
    listRead.resolve([agentRow]);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        ...agentRow,
        adapterConfig: {},
        agentConfig: {},
        runtimeConfig: {},
      },
    ]);
  });

  it("starts heartbeat event and redaction-setting reads together without changing the event shape", async () => {
    const eventRead = deferred<Array<Record<string, unknown>>>();
    const settingsRead = deferred<{ censorUsernameInLogs: boolean }>();
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
    });
    mockHeartbeatService.listEvents.mockReturnValue(eventRead.promise);
    mockInstanceSettings.getGeneral.mockReturnValue(settingsRead.promise);

    const eventRow = {
      id: "event-1",
      runId: "run-1",
      seq: 4,
      eventType: "stdout",
      payload: { message: "hello" },
      createdAt: "2026-11-30T00:00:00.000Z",
    };
    const pending = getPending(createApp(), "/api/heartbeat-runs/run-1/events?afterSeq=3&limit=2");

    await flushRoute();
    expect(mockHeartbeatService.listEvents).toHaveBeenCalledWith("run-1", 3, 2);
    expect(mockInstanceSettings.getGeneral).toHaveBeenCalledTimes(1);

    settingsRead.resolve({ censorUsernameInLogs: false });
    eventRead.resolve([eventRow]);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(res.body).toEqual([eventRow]);
  });
});
