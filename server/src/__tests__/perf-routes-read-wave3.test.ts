import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { workflowRoutes } from "../routes/workflows.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const WORKFLOW_ID = "33333333-3333-4333-8333-333333333333";
const RUN_ID = "44444444-4444-4444-8444-444444444444";
const ISSUE_ID = "55555555-5555-4555-8555-555555555555";
const STEP_RUN_ID = "66666666-6666-4666-8666-666666666666";
const AGENT_ID = "77777777-7777-4777-8777-777777777777";

const mockWorkflowService = vi.hoisted(() => ({
  getDefinition: vi.fn(),
  getRun: vi.fn(),
  listStepRuns: vi.fn(),
}));

const mockWorkProductsService = vi.hoisted(() => ({
  listForIssue: vi.fn(),
}));

const mockSafeMarkerForWorkflowRun = vi.hoisted(() => vi.fn());
const mockAttachStepRunHumanWaitDecisions = vi.hoisted(() => vi.fn());

vi.mock("../services/workflow/engine.js", () => ({
  workflowService: mockWorkflowService,
}));

vi.mock("../services/issues.js", () => ({
  issueService: () => ({
    getById: vi.fn(),
    update: vi.fn(),
  }),
}));

vi.mock("../services/work-products.js", () => ({
  resolveWorkProductLocalFilePath: () => null,
  resolveWorkProductOpenTarget: () => null,
  resolveWorkProductBrowserOpenTarget: () => null,
  toIssueWorkProduct: (row: unknown) => row,
  workProductService: () => mockWorkProductsService,
}));

vi.mock("../services/operator-approval-wait.js", () => {
  const notWaiting = { waiting: false, operatorDecisionIds: [], approvalIds: [] };
  return {
    NOT_WAITING_ON_OPERATOR_APPROVAL: notWaiting,
    safeMarkerForWorkflowRun: mockSafeMarkerForWorkflowRun,
    safeMarkerForIssue: vi.fn(async () => notWaiting),
    operatorApprovalWaitService: () => ({
      markersForIssueIds: vi.fn(async () => new Map()),
      markerForIssue: vi.fn(async () => notWaiting),
      markerForWorkflowRun: vi.fn(async () => notWaiting),
    }),
  };
});

vi.mock("../services/workflow/step-run-decision-overlay.js", () => ({
  attachStepRunHumanWaitDecisions: mockAttachStepRunHumanWaitDecisions,
}));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

type DeferredQuery = {
  chain: Record<string, unknown>;
  resolve: (rows: unknown[]) => void;
};

function createDeferredQuery(): DeferredQuery {
  let resolvePromise!: (rows: unknown[]) => void;
  const promise = new Promise<unknown[]>((resolve) => {
    resolvePromise = resolve;
  });
  const chain: Record<string, unknown> = {
    from: vi.fn(() => chain),
    where: vi.fn(() => chain),
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
  };
  return { chain, resolve: resolvePromise };
}

function createFakeDb() {
  const queries: DeferredQuery[] = [];
  const select = vi.fn(() => {
    const query = createDeferredQuery();
    queries.push(query);
    return query.chain;
  });
  return { db: { select }, queries, select };
}

async function flushAsync(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function workflowRun(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    workflowId: WORKFLOW_ID,
    companyId: COMPANY_ID,
    missionId: null,
    status: "running",
    triggeredBy: "board",
    triggerSource: "api",
    parentIssueId: null,
    metadata: {},
    startedAt: new Date("2026-11-30T00:02:00.000Z"),
    completedAt: null,
    createdAt: new Date("2026-11-30T00:01:00.000Z"),
    ...overrides,
  };
}

function workflowDefinition() {
  return {
    id: WORKFLOW_ID,
    companyId: COMPANY_ID,
    name: "Operations flow",
    description: "Read hot path fixture",
    status: "active",
    source: "native",
    sourceKind: "workflow",
    triggerLabels: [],
    labelIds: [],
    steps: [
      {
        id: "step-1",
        name: "Research",
        title: "Research",
        agentId: AGENT_ID,
        dependencies: [],
        toolNames: [],
      },
    ],
    legacyMetadata: {},
    createdAt: new Date("2026-11-30T00:00:00.000Z"),
    updatedAt: new Date("2026-11-30T00:00:30.000Z"),
  };
}

function stepRun() {
  return {
    id: STEP_RUN_ID,
    workflowRunId: RUN_ID,
    stepId: "step-1",
    issueId: ISSUE_ID,
    status: "running",
    startedAt: new Date("2026-11-30T00:02:00.000Z"),
    completedAt: null,
  };
}

function createApp(db: unknown = {}, actor: Record<string, unknown> = {
  type: "board",
  userId: "board-user-1",
  companyIds: [COMPANY_ID],
  source: "authenticated",
  isInstanceAdmin: true,
}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", workflowRoutes(db as never));
  app.use(errorHandler);
  return app;
}

describe("read hot routes wave 3 query concurrency", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockWorkflowService.getRun.mockResolvedValue(workflowRun());
    mockWorkflowService.getDefinition.mockResolvedValue(workflowDefinition());
    mockWorkflowService.listStepRuns.mockResolvedValue([stepRun()]);
    mockWorkProductsService.listForIssue.mockResolvedValue([]);
    mockSafeMarkerForWorkflowRun.mockResolvedValue({ waiting: false, operatorDecisionIds: [], approvalIds: [] });
    mockAttachStepRunHumanWaitDecisions.mockImplementation(async (_db, _companyId, stepRuns) =>
      stepRuns.map((stepRun: Record<string, unknown>) => ({ ...stepRun })),
    );
  });

  it("starts workflow step-run and approval-wait reads together on the run GET", async () => {
    const stepRunsRead = deferred<unknown[]>();
    const approvalWaitRead = deferred<Record<string, unknown>>();
    mockWorkflowService.listStepRuns.mockReturnValue(stepRunsRead.promise);
    mockSafeMarkerForWorkflowRun.mockReturnValue(approvalWaitRead.promise);

    const pending = request(createApp()).get(`/api/workflow-runs/${RUN_ID}`).then((res) => res);
    await flushAsync();

    expect(mockWorkflowService.listStepRuns).toHaveBeenCalledTimes(1);
    expect(mockSafeMarkerForWorkflowRun).toHaveBeenCalledTimes(1);

    const approvalWait = { waiting: true, operatorDecisionIds: ["decision-1"], approvalIds: [] };
    stepRunsRead.resolve([stepRun()]);
    approvalWaitRead.resolve(approvalWait);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(res.body.run.waitingOnOperatorApproval).toEqual(approvalWait);
    expect(res.body.stepRuns).toHaveLength(1);
    expect(res.body.stepRuns[0]).toEqual(expect.objectContaining({ id: STEP_RUN_ID, issueId: ISSUE_ID }));
  });

  it("fans out independent detail reads after workflow access and base reads complete", async () => {
    const { db, queries, select } = createFakeDb();
    const definitionRead = deferred<Record<string, unknown>>();
    const stepRunsRead = deferred<unknown[]>();
    const productsRead = deferred<unknown[]>();
    const approvalWaitRead = deferred<Record<string, unknown>>();
    const overlayRead = deferred<unknown[]>();
    mockWorkflowService.getDefinition.mockReturnValue(definitionRead.promise);
    mockWorkflowService.listStepRuns.mockReturnValue(stepRunsRead.promise);
    mockWorkProductsService.listForIssue.mockReturnValue(productsRead.promise);
    mockSafeMarkerForWorkflowRun.mockReturnValue(approvalWaitRead.promise);
    mockAttachStepRunHumanWaitDecisions.mockReturnValue(overlayRead.promise);

    const pending = request(createApp(db)).get(`/api/workflow-runs/${RUN_ID}/detail`).then((res) => res);
    await flushAsync();
    expect(select).toHaveBeenCalledTimes(1);

    definitionRead.resolve(workflowDefinition());
    stepRunsRead.resolve([stepRun()]);
    queries[0]?.resolve([{ id: AGENT_ID, name: "Research Agent" }]);
    await flushAsync();

    expect(select).toHaveBeenCalledTimes(2);
    expect(mockWorkProductsService.listForIssue).toHaveBeenCalledWith(ISSUE_ID);
    expect(mockSafeMarkerForWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockAttachStepRunHumanWaitDecisions).toHaveBeenCalledTimes(1);

    const approvalWait = { waiting: true, operatorDecisionIds: ["decision-2"], approvalIds: [] };
    const humanWaitDecision = { decisionId: "decision-2", status: "pending", pausedAt: "2026-11-30T00:03:00.000Z", resolvedAt: null };
    queries[1]?.resolve([{ id: ISSUE_ID, identifier: "PC-42" }]);
    productsRead.resolve([{ id: "product-1", issueId: ISSUE_ID, title: "Operator brief", type: "document", createdAt: new Date("2026-11-30T00:04:00.000Z") }]);
    approvalWaitRead.resolve(approvalWait);
    overlayRead.resolve([{ ...stepRun(), humanWaitDecision }]);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(res.body.run.waitingOnOperatorApproval).toEqual(approvalWait);
    expect(res.body.workflow.steps[0].agentName).toBe("Research Agent");
    expect(res.body.stepRuns[0]).toEqual(expect.objectContaining({
      issueId: ISSUE_ID,
      issueIdentifier: "PC-42",
      humanWaitDecision,
      workProducts: [expect.objectContaining({ id: "product-1", title: "Operator brief" })],
    }));
  });

  it("does not start downstream parallel reads when run access fails closed", async () => {
    const res = await request(createApp({}, {
      type: "agent",
      agentId: AGENT_ID,
      companyId: OTHER_COMPANY_ID,
      source: "api_key",
    })).get(`/api/workflow-runs/${RUN_ID}`);

    expect(res.status).toBe(404);
    expect(mockWorkflowService.listStepRuns).not.toHaveBeenCalled();
    expect(mockSafeMarkerForWorkflowRun).not.toHaveBeenCalled();
  });
});
