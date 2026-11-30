import { randomUUID } from "node:crypto";
import express from "express";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { HttpError } from "../errors.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { createIssueRecord } from "../services/issue-create-records.js";
import { workflowService } from "../services/workflow/engine.js";
import { clearWorkflowAgentApiTestDb } from "./helpers/workflow-agent-api-cleanup.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const { completionFinalizationFailure } = vi.hoisted(() => ({
  completionFinalizationFailure: { current: null as Error | null },
}));

vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => {
      const service = actual.heartbeatService(...args);
      const finalize = service.finalizeLinkedRunsForIssueStatus;
      return {
        ...service,
        finalizeLinkedRunsForIssueStatus: async (
          input: Parameters<typeof finalize>[0],
        ) => {
          if (completionFinalizationFailure.current) throw completionFinalizationFailure.current;
          return finalize(input);
        },
      };
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type TestActor = {
  type: "board";
  userId: string;
  isInstanceAdmin: true;
  source: "local_implicit";
} | {
  type: "agent";
  source: "agent_jwt";
  companyId: string;
  agentId: string;
  runId?: string;
};

function createApp(db: Db, actor: TestActor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as typeof req & { actor: TestActor }).actor = actor;
    next();
  });
  app.use("/api", workflowAgentApiRoutes(db));
  app.use(errorHandler);
  return app;
}

describeDb("workflow completion synchronization", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-completion-sync-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    completionFinalizationFailure.current = null;
    vi.restoreAllMocks();
    await clearWorkflowAgentApiTestDb(db);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedAssignedWorkflowIssue() {
    const companyId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Completion Co",
      issuePrefix: "CMP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Reporter",
      role: "operator",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(workflowDefinitions).values({
      id: workflowId,
      companyId,
      name: "completion-sync",
      stepsJson: [{ id: "produce-report", name: "Produce report", dependencies: [] }],
    });
    await db.insert(workflowRuns).values({
      id: workflowRunId,
      workflowId,
      companyId,
      missionId: null,
      triggeredBy: "system",
      status: "running",
    });
    const issue = await createIssueRecord(db, companyId, {
      id: issueId,
      title: "Produce report",
      status: "in_progress",
      originKind: "workflow_execution",
      originRunId: workflowRunId,
      missionId: null,
      startedAt: new Date("2026-07-06T00:00:00.000Z"),
    }, false);
    const stepRunId = randomUUID();
    await db.insert(workflowStepRuns).values({
      id: stepRunId,
      workflowRunId,
      stepId: "produce-report",
      issueId,
      status: "running",
      startedAt: new Date("2026-07-06T00:00:01.000Z"),
    });
    const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    const wakeId = randomUUID();
    const attemptProof = {
      schemaVersion: 1 as const,
      companyId,
      agentId,
      issueId,
      missionId: null,
      workflowRunId,
      stepRunId,
      executionGeneration: stepRun.executionGeneration,
      retryCount: stepRun.retryCount,
      iterationIndex: stepRun.iterationIndex,
      wakeupRequestId: wakeId,
      parentHeartbeatRunId: null,
    };
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "workflow_resume",
      requestKind: "workflow_resume",
      issueId,
      missionId: null,
      workflowRunId,
      workflowStepRunId: stepRunId,
      workflowExecutionGeneration: stepRun.executionGeneration,
      status: "claimed",
      runId,
      requestedAt: new Date("2026-07-06T00:00:01.500Z"),
      requestedByActorType: "system",
      requestedByActorId: "test-seed",
      payload: {
        issueId,
        workflowRunId,
        workflowStepRunId: stepRunId,
        __paperclipWorkflowProducerAttempt: attemptProof,
      },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      status: "running",
      startedAt: new Date("2026-07-06T00:00:02.000Z"),
      wakeupRequestId: wakeId,
      workflowStepRunId: stepRunId,
      workflowExecutionGeneration: stepRun.executionGeneration,
    });
    await db.update(issues).set({ assigneeAgentId: agentId, checkoutRunId: runId }).where(eq(issues.id, issueId));
    const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return { issue: seededIssue, agentId, runId, workflowRunId, stepRunId };
  }

  async function postCompletion(
    seed: Awaited<ReturnType<typeof seedAssignedWorkflowIssue>>,
    actor: TestActor = {
      type: "agent",
      source: "agent_jwt",
      companyId: seed.issue.companyId,
      agentId: seed.agentId,
      runId: seed.runId,
    },
  ) {
    return request(createApp(db, actor))
      .post(`/api/issues/${seed.issue.id}/workflow/complete`)
      .send({ comment: "done" });
  }

  it("runs exactly one workflow sync for a normal completion", async () => {
    const seed = await seedAssignedWorkflowIssue();
    const syncSpy = vi.spyOn(workflowService, "syncRunStatusForIssue");

    const response = await postCompletion(seed);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledWith(db, seed.issue.id, "workflow_agent_api");
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, seed.stepRunId));
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, seed.workflowRunId));
    expect(step?.status).toBe("completed");
    expect(run?.status).toBe("completed");
  });

  it("recovers with the same single sync when completion is repeated after a crash", async () => {
    const seed = await seedAssignedWorkflowIssue();
    await db.update(issues).set({
      status: "done",
      completedAt: new Date("2026-07-06T01:00:00.000Z"),
      checkoutRunId: null,
    }).where(eq(issues.id, seed.issue.id));
    const syncSpy = vi.spyOn(workflowService, "syncRunStatusForIssue");

    const response = await postCompletion(seed, {
      type: "board",
      userId: "board",
      isInstanceAdmin: true,
      source: "local_implicit",
    });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, seed.stepRunId));
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, seed.workflowRunId));
    expect(step?.status).toBe("completed");
    expect(run?.status).toBe("completed");
  });

  it("runs completion sync and rethrows the original error when finalization fails", async () => {
    const seed = await seedAssignedWorkflowIssue();
    const syncSpy = vi.spyOn(workflowService, "syncRunStatusForIssue");
    completionFinalizationFailure.current = new HttpError(422, "finalization failure proof");

    const response = await postCompletion(seed);

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body).toMatchObject({ error: "finalization failure proof" });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledWith(db, seed.issue.id, "workflow_agent_api");
  });
});
