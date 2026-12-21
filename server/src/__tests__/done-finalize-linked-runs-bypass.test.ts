import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueWorkProducts,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperwork/db";
import { errorHandler } from "../middleware/index.js";
import { workflowRoutes } from "../routes/workflows.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cancelOutstandingWorkflowIssues } from "../services/workflow/workflow-cancellation.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";

type FinalizeCall = {
  issueId: string;
  companyId: string;
  status: string;
  linkedRunIds?: Array<string | null | undefined>;
  excludeRunId?: string | null;
};

const finalizeCalls = vi.hoisted(() => [] as FinalizeCall[]);
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => {
      const service = actual.heartbeatService(...args);
      const finalize = service.finalizeLinkedRunsForIssueStatus;
      return {
        ...service,
        finalizeLinkedRunsForIssueStatus: async (input: Parameters<typeof finalize>[0]) => {
          finalizeCalls.push(input);
          return finalize(input);
        },
      };
    },
  };
});
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
async function seedBase(db: ReturnType<typeof createDb>) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Done finalize", issuePrefix: randomUUID() });
  await db.insert(agents).values({ id: agentId, companyId, name: "Owner", status: "active" });
  return { companyId, agentId };
}

async function insertLinkedRuns(
  db: ReturnType<typeof createDb>,
  input: { companyId: string; agentId: string; issueId: string },
) {
  const ownerRunId = randomUUID();
  await db.insert(heartbeatRuns).values([
    { id: ownerRunId, companyId: input.companyId, agentId: input.agentId, issueId: input.issueId, status: "running" },
    { id: randomUUID(), companyId: input.companyId, agentId: input.agentId, issueId: input.issueId, status: "running" },
  ]);
  await db.update(issues).set({ checkoutRunId: ownerRunId, executionRunId: ownerRunId }).where(eq(issues.id, input.issueId));
  return { checkoutRunId: ownerRunId, executionRunId: ownerRunId };
}
function createWorkflowApp(db: ReturnType<typeof createDb>, companyId: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as typeof req & { actor: unknown }).actor = {
      type: "board",
      userId: "board-user-1",
      companyIds: [companyId],
      source: "authenticated",
      isInstanceAdmin: true,
    };
    next();
  });
  app.use("/api", workflowRoutes(db));
  app.use(errorHandler);
  return app;
}

describeDb("terminal issue linked-run finalization bypasses", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("done-finalize-bypass-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  beforeEach(() => {
    finalizeCalls.length = 0;
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("manual-complete finalizes linked workflow issue runs after done", async () => {
    const { companyId, agentId } = await seedBase(db);
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Manual workflow issue",
      status: "in_progress",
      assigneeAgentId: agentId,
      originKind: "workflow_execution",
    }).returning({ id: issues.id });
    const linked = await insertLinkedRuns(db, { companyId, agentId, issueId: issue.id });

    const res = await request(createWorkflowApp(db, companyId))
      .post(`/api/issues/${issue.id}/workflow/manual-complete`)
      .send({});

    expect(res.status).toBe(200);
    expect(finalizeCalls).toContainEqual(expect.objectContaining({
      issueId: issue.id,
      companyId,
      status: "done",
      linkedRunIds: [linked.checkoutRunId, linked.executionRunId],
    }));
    const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.issueId, issue.id));
    expect(runs.map((run) => run.status).sort()).toEqual(["succeeded", "succeeded"]);
  });

  it("direct cancelOutstandingWorkflowIssues finalizes every cancelled outstanding issue run", async () => {
    const { companyId, agentId } = await seedBase(db);
    const workflowId = randomUUID();
    const runId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Cancel me", stepsJson: [] });
    await db.insert(workflowRuns).values({
      id: runId,
      workflowId,
      companyId,
      status: "running",
      triggeredBy: "test",
      startedAt: new Date(),
    });
    const issueIds = [randomUUID(), randomUUID()];
    for (const issueId of issueIds) {
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Outstanding workflow issue",
        status: "in_progress",
        assigneeAgentId: agentId,
        originKind: "workflow_execution",
        originRunId: runId,
      });
    }
    const linked = [
      await insertLinkedRuns(db, { companyId, agentId, issueId: issueIds[0]! }),
      await insertLinkedRuns(db, { companyId, agentId, issueId: issueIds[1]! }),
    ];

    await expect(cancelOutstandingWorkflowIssues(db, runId, companyId)).resolves.toHaveLength(2);

    for (const [index, issueId] of issueIds.entries()) {
      expect(finalizeCalls).toContainEqual(expect.objectContaining({
        issueId,
        companyId,
        status: "cancelled",
        linkedRunIds: [linked[index]!.checkoutRunId, linked[index]!.executionRunId],
      }));
    }
    const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.companyId, companyId));
    expect(runs.every((run) => run.status === "cancelled")).toBe(true);
  });

  it("recover_artifact handback keeps the active owner unblock run running", async () => {
    const { companyId, agentId } = await seedBase(db);
    const sourceAgentId = randomUUID();
    await db.insert(agents).values({ id: sourceAgentId, companyId, name: "Source worker", status: "active" });
    const missionId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const ownerRunId = randomUUID();
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Recover", status: "active" });
    await db.insert(workflowDefinitions).values({
      id: workflowId,
      companyId,
      name: "Source workflow",
      stepsJson: [{ id: "src", name: "Source", agentId: sourceAgentId, dependencies: [] }],
    });
    await db.insert(workflowRuns).values({
      id: workflowRunId,
      workflowId,
      companyId,
      missionId,
      status: "running",
      triggeredBy: "test",
      startedAt: new Date(),
    });
    const [source] = await db.insert(issues).values({
      companyId,
      missionId,
      title: "Blocked source",
      status: "blocked",
      assigneeAgentId: sourceAgentId,
      originKind: "workflow_execution",
      originRunId: workflowRunId,
    }).returning({ id: issues.id });
    const [stepRun] = await db.insert(workflowStepRuns).values({
      workflowRunId,
      stepId: "src",
      issueId: source.id,
      status: "running",
      startedAt: new Date(),
    }).returning({ id: workflowStepRuns.id });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId: sourceAgentId,
      source: "test",
      status: "queued",
      reason: "workflow_step_runnable",
      requestKind: "workflow_resume",
      issueId: source.id,
      missionId,
      workflowRunId,
      workflowStepRunId: stepRun.id,
    });
    const [unblock] = await db.insert(issues).values({
      companyId,
      missionId,
      title: "Recover artifact",
      status: "in_progress",
      assigneeAgentId: agentId,
      originKind: "mission_main_executor_unblock",
      originId: source.id,
    }).returning({ id: issues.id });
    await db.insert(heartbeatRuns).values({
      id: ownerRunId,
      companyId,
      agentId,
      issueId: unblock.id,
      status: "running",
      startedAt: new Date(),
    });
    await db.update(issues).set({ checkoutRunId: ownerRunId, executionRunId: ownerRunId })
      .where(eq(issues.id, unblock.id));
    const workProductId = randomUUID();
    await db.insert(issueWorkProducts).values({
      id: workProductId,
      companyId,
      issueId: source.id,
      type: "file",
      provider: "local",
      title: "Recovered artifact",
      externalId: `/tmp/recovered-${workProductId}.json`,
      status: "active",
      isPrimary: true,
      metadata: { path: `/tmp/recovered-${workProductId}.json` },
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: "workflow-agent-api",
      action: "issue.workflow_artifact_registered",
      entityType: "issue",
      entityId: source.id,
      details: { workProductId },
    });

    await submitMissionOwnerDecision({
      db,
      issueId: unblock.id,
      actor: { actorType: "agent", actorId: agentId, agentId, runId: ownerRunId },
      data: { decision: "recover_artifact", sourceIssueRef: source.id },
    });

    expect(finalizeCalls).not.toContainEqual(expect.objectContaining({
      issueId: unblock.id,
      companyId,
      status: "done",
    }));
    const [ownerRun] = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, ownerRunId));
    expect(ownerRun).toEqual({ status: "running", errorCode: null });
  });
});
