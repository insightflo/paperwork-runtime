import express, { type Request } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { endpointBotRoutes } from "../routes/endpoint-bots.js";
import { metricsRoutes } from "../routes/metrics.js";
import { secretRoutes } from "../routes/secrets.js";
import { mountWorkflowReplacementRoutes } from "../routes/workflow-replacement.js";
import { createEndpointBotPairingService, createMemoryEndpointBotPairingStore } from "../services/endpoint-bot-pairing.js";
import { createEndpointAuditStore } from "../services/endpoint-task-audit.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const AGENT_A = "33333333-3333-4333-8333-333333333333";
const RUN_A = "55555555-5555-4555-8555-555555555555";
const APPROVAL_A = "66666666-6666-4666-8666-666666666666";

const mockAccessService = vi.hoisted(() => ({ getMembership: vi.fn(), canUser: vi.fn() }));
const mockSecretService = vi.hoisted(() => ({ list: vi.fn(), listProviders: vi.fn() }));
const mockToolService = vi.hoisted(() => ({ listDefinitions: vi.fn() }));
const mockReplacement = vi.hoisted(() => ({
  proposeReplacement: vi.fn(),
  approveReplacement: vi.fn(),
  resolveReplacement: vi.fn(),
  resubmitReplacement: vi.fn(),
}));
const mockOperatorCorrection = vi.hoisted(() => ({ supersedeFalseCompletedWorkflowRun: vi.fn() }));

vi.mock("../services/access.js", () => ({ accessService: () => mockAccessService }));
vi.mock("../services/index.js", () => ({ secretService: () => mockSecretService, logActivity: vi.fn(async () => undefined) }));
vi.mock("../services/tools/registry.js", () => ({ toolService: mockToolService }));
vi.mock("../services/workflow/replacement-approval.js", () => mockReplacement);
vi.mock("../services/workflow/operator-correction.js", () => mockOperatorCorrection);

function boardActor(userId: string, overrides: Record<string, unknown> = {}): Request["actor"] {
  return {
    type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: [COMPANY_A], ...overrides,
  } as Request["actor"];
}

function agentActor(): Request["actor"] {
  return { type: "agent", source: "agent_key", agentId: AGENT_A, companyId: COMPANY_A, runId: null } as Request["actor"];
}

function mockRole(role: "owner" | "admin" | "member" | "viewer" | null) {
  mockAccessService.getMembership.mockResolvedValue(role ? { status: "active", membershipRole: role } : null);
  mockAccessService.canUser.mockResolvedValue(false);
}

function createApp(actor: Request["actor"] | undefined, mount: (app: express.Express) => void) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (actor !== undefined) req.actor = actor;
    next();
  });
  mount(app);
  app.use(errorHandler);
  return app;
}

describe("Wave 10B Stage 1a: endpoint-bots P0 authz", () => {
  let store: ReturnType<typeof createMemoryEndpointBotPairingStore>;
  let deviceId: string;

  beforeEach(() => {
    vi.clearAllMocks();
    store = createMemoryEndpointBotPairingStore();
    const svc = createEndpointBotPairingService(store);
    const pair = svc.issuePairingCode({
      companyId: COMPANY_A, botName: "dev-laptop", requestedFolders: [{ path: "/workspace", mode: "rw" }],
    });
    deviceId = svc.completePairing({ code: pair.code, os: "linux", arch: "arm64", detectedClis: ["codex"] }).deviceId;
  });

  const mountEndpointBots = (app: express.Express) => {
    app.use("/api", endpointBotRoutes(store, createEndpointAuditStore(), {} as never));
  };

  it("denies viewer and agent with 403 on pairing-codes and tasks", async () => {
    mockRole("viewer");
    const viewerApp = createApp(boardActor("viewer-1"), mountEndpointBots);
    const pairingBody = { botName: "bot-a", requestedFolders: [{ path: "/workspace", mode: "ro" }] };
    const taskBody = { kind: "read_file", targetPath: "/workspace/README.md" };

    expect((await request(viewerApp).post(`/api/companies/${COMPANY_A}/endpoints/pairing-codes`).send(pairingBody)).status).toBe(403);
    expect((await request(viewerApp).post(`/api/companies/${COMPANY_A}/endpoints/${deviceId}/tasks`).send(taskBody)).status).toBe(403);

    const agentApp = createApp(agentActor(), mountEndpointBots);
    expect((await request(agentApp).post(`/api/companies/${COMPANY_A}/endpoints/pairing-codes`).send(pairingBody)).status).toBe(403);
    expect((await request(agentApp).post(`/api/companies/${COMPANY_A}/endpoints/${deviceId}/tasks`).send(taskBody)).status).toBe(403);
  });

  it.each(["member", "admin"] as const)("allows %s board actor on pairing-codes and tasks", async (role) => {
    mockRole(role);
    const app = createApp(boardActor(`${role}-1`), mountEndpointBots);

    const pairRes = await request(app)
      .post(`/api/companies/${COMPANY_A}/endpoints/pairing-codes`)
      .send({ botName: `${role}-bot`, requestedFolders: [{ path: "/workspace", mode: "ro" }] });
    expect(pairRes.status).toBe(201);

    const taskRes = await request(app)
      .post(`/api/companies/${COMPANY_A}/endpoints/${deviceId}/tasks`)
      .send({ kind: "read_file", targetPath: "/workspace/README.md" });
    expect(taskRes.status).toBe(201);
  });
});

describe("Wave 10B Stage 1a: workflow-replacement P1 authz", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReplacement.proposeReplacement.mockResolvedValue({ id: APPROVAL_A, status: "pending" });
    mockReplacement.approveReplacement.mockResolvedValue({ id: APPROVAL_A, status: "approved" });
    mockReplacement.resolveReplacement.mockResolvedValue({ id: APPROVAL_A, status: "rejected" });
    mockReplacement.resubmitReplacement.mockResolvedValue({ id: APPROVAL_A, status: "pending" });
    mockOperatorCorrection.supersedeFalseCompletedWorkflowRun.mockResolvedValue({ runId: "new-run-1" });
  });

  const mountReplacements = (app: express.Express) => {
    const router = express.Router();
    mountWorkflowReplacementRoutes(router, {} as never);
    app.use("/api", router);
  };

  it.each(["viewer", "member"] as const)("denies %s with 403 on approve, reject, resubmit, and operator-correction", async (role) => {
    mockRole(role);
    const app = createApp(boardActor(`${role}-1`), mountReplacements);

    expect((await request(app).post(`/api/companies/${COMPANY_A}/workflow-replacements/${APPROVAL_A}/approve`).send({})).status).toBe(403);
    expect((await request(app).post(`/api/companies/${COMPANY_A}/workflow-replacements/${APPROVAL_A}/reject`).send({})).status).toBe(403);
    expect((await request(app).post(`/api/companies/${COMPANY_A}/workflow-replacements/${APPROVAL_A}/request-revision`).send({})).status).toBe(403);
    expect((await request(app).post(`/api/companies/${COMPANY_A}/workflow-replacements/${APPROVAL_A}/resubmit`).send({})).status).toBe(403);
    expect((await request(app).post(`/api/companies/${COMPANY_A}/workflow-runs/${RUN_A}/operator-correction`).send({ reason: "bad" })).status).toBe(403);

    expect(mockReplacement.approveReplacement).not.toHaveBeenCalled();
    expect(mockReplacement.resolveReplacement).not.toHaveBeenCalled();
    expect(mockReplacement.resubmitReplacement).not.toHaveBeenCalled();
    expect(mockOperatorCorrection.supersedeFalseCompletedWorkflowRun).not.toHaveBeenCalled();
  });

  it("allows admin on decision routes and keeps POST /workflow-replacements agent-callable", async () => {
    mockRole("admin");
    const adminApp = createApp(boardActor("admin-1"), mountReplacements);

    expect((await request(adminApp).post(`/api/companies/${COMPANY_A}/workflow-replacements/${APPROVAL_A}/approve`).send({})).status).toBe(200);
    expect((await request(adminApp).post(`/api/companies/${COMPANY_A}/workflow-replacements/${APPROVAL_A}/reject`).send({})).status).toBe(200);
    expect((await request(adminApp).post(`/api/companies/${COMPANY_A}/workflow-replacements/${APPROVAL_A}/resubmit`).send({})).status).toBe(200);
    expect((await request(adminApp).post(`/api/companies/${COMPANY_A}/workflow-runs/${RUN_A}/operator-correction`).send({ reason: "fix" })).status).toBe(201);

    const agentApp = createApp(agentActor(), mountReplacements);
    expect((await request(agentApp).post(`/api/companies/${COMPANY_A}/workflow-replacements`).send({ reason: "propose" })).status).toBe(201);
    expect(mockReplacement.proposeReplacement).toHaveBeenCalledTimes(1);
  });
});

describe("Wave 10B Stage 1a: metrics P2 authz", () => {
  const mountMetrics = (app: express.Express) => {
    app.use("/api/metrics", metricsRoutes());
  };

  it.each(["/api/metrics", "/api/metrics/json"])("enforces 401/403/200 matrix on %s", async (path) => {
    expect((await request(createApp(undefined, mountMetrics)).get(path)).status).toBe(401);
    expect((await request(createApp({ type: "none", source: "none" } as Request["actor"], mountMetrics)).get(path)).status).toBe(401);
    expect((await request(createApp(boardActor("member-1"), mountMetrics)).get(path)).status).toBe(403);
    expect((await request(createApp(agentActor(), mountMetrics)).get(path)).status).toBe(403);
    expect((await request(createApp({ type: "board", source: "local_implicit" } as Request["actor"], mountMetrics)).get(path)).status).toBe(200);
    expect((await request(createApp(boardActor("sysadmin-1", { isInstanceAdmin: true }), mountMetrics)).get(path)).status).toBe(200);
  });
});

describe("Wave 10B Stage 1a: secrets GET P2 authz", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSecretService.list.mockResolvedValue([{ id: "sec-1", companyId: COMPANY_A, name: "api-key" }]);
    mockToolService.listDefinitions.mockResolvedValue([]);
  });

  const mountSecrets = (app: express.Express) => {
    app.use("/api", secretRoutes({} as never));
  };

  it("denies viewer with 403 and allows member with 200 on GET /companies/:companyId/secrets", async () => {
    mockRole("viewer");
    const viewerApp = createApp(boardActor("viewer-1"), mountSecrets);
    expect((await request(viewerApp).get(`/api/companies/${COMPANY_A}/secrets`)).status).toBe(403);
    expect(mockSecretService.list).not.toHaveBeenCalled();

    mockRole("member");
    const memberApp = createApp(boardActor("member-1"), mountSecrets);
    const res = await request(memberApp).get(`/api/companies/${COMPANY_A}/secrets`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: "sec-1", companyId: COMPANY_A, name: "api-key", usedByTools: [] }]);
  });
});
