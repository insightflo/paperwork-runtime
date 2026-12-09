import { randomUUID } from "node:crypto";
import express from "express";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { clearWorkflowAgentApiTestDb } from "./helpers/workflow-agent-api-cleanup.js";
import { errorHandler } from "../middleware/index.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { issueService } from "../services/issues.js";
import { desiredValidationCheckStepStatus, loadLatestValidationVerdicts, type WorkflowValidationIssueBinding } from "../services/workflow/dag-validation-verdicts.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;

type TestActor =
  | { type: "board"; source: "local_implicit"; userId: string; isInstanceAdmin: boolean; companyIds: string[] }
  | { type: "agent"; source: "agent_jwt"; companyId: string; agentId: string; runId?: string };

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

describeEP("CP2-AD: verdict execution window (Bug A) + fail-closed board verdict (Bug D)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("cp2-ad-verdict-window-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => { await clearWorkflowAgentApiTestDb(db); });
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function seedQaWorld(opts: { stepExecutionGeneration?: number; issueStartedAt: Date; issueCheckoutRunId?: string | null; issueStatus?: string }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const issueId = randomUUID();
    const stepRunId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "CP2 Co", issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "QA Agent", role: "qa", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId, name: "cp2-qa-wf",
      stepsJson: [{ id: "qa-check", name: "QA Check", type: "qa", dependencies: [] }],
    });
    await db.insert(workflowRuns).values({
      id: workflowRunId, workflowId, companyId, triggeredBy: "system", status: "running",
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "[QA] Check", status: opts.issueStatus ?? "done",
      assigneeAgentId: agentId, originKind: "workflow_execution", originRunId: workflowRunId,
      startedAt: opts.issueStartedAt,
    });
    if (opts.issueCheckoutRunId) {
      await db.insert(heartbeatRuns).values({
        id: opts.issueCheckoutRunId, companyId, agentId, issueId, status: "running",
        startedAt: opts.issueStartedAt,
      });
      await db.update(issues)
        .set({ checkoutRunId: opts.issueCheckoutRunId, executionRunId: opts.issueCheckoutRunId })
        .where(eq(issues.id, issueId));
    }
    await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId, stepId: "qa-check", issueId, status: "running",
      executionGeneration: opts.stepExecutionGeneration ?? 2,
      startedAt: opts.issueStartedAt,
    });
    const bindings = new Map<string, WorkflowValidationIssueBinding>([
      [issueId, { companyId, workflowRunId, workflowStepRunId: stepRunId }],
    ]);
    return { companyId, agentId, workflowRunId, issueId, stepRunId, bindings };
  }

  it("Bug A1: checkout preserves startedAt on same checkoutRunId and resets it on a different run", async () => {
    const originalStartedAt = new Date("2026-01-01T05:00:00.000Z");
    const run1 = randomUUID();
    const run2 = randomUUID();
    const { companyId, agentId, issueId } = await seedQaWorld({
      issueStartedAt: originalStartedAt, issueStatus: "todo",
    });
    await db.insert(heartbeatRuns).values([
      { id: run1, companyId, agentId, issueId, status: "running", startedAt: originalStartedAt },
      { id: run2, companyId, agentId, issueId, status: "running", startedAt: new Date("2026-01-01T05:10:00.000Z") },
    ]);
    await db.update(issues)
      .set({ status: "in_progress", checkoutRunId: run1, executionRunId: run1, startedAt: originalStartedAt })
      .where(eq(issues.id, issueId));

    const svc = issueService(db);
    const sameRun = await svc.checkout(issueId, agentId, ["todo", "in_progress"], run1);
    expect(sameRun.startedAt?.toISOString()).toBe(originalStartedAt.toISOString());

    await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, issueId));
    const newRun = await svc.checkout(issueId, agentId, ["todo", "in_progress"], run2);
    expect(newRun.startedAt).not.toBeNull();
    expect(newRun.startedAt!.getTime()).toBeGreaterThan(originalStartedAt.getTime());
  });

  it("Bug A2(a): accepts verdict with matching executionGeneration even when createdAt < startedAt (-30.7s)", async () => {
    const startedAt = new Date("2026-12-10T05:20:30.700Z");
    const verdictAt = new Date("2026-12-10T05:20:00.000Z");
    const verdictRunId = randomUUID();
    const world = await seedQaWorld({ stepExecutionGeneration: 2, issueStartedAt: startedAt });
    await db.insert(heartbeatRuns).values({
      id: verdictRunId, companyId: world.companyId, agentId: world.agentId, issueId: world.issueId,
      status: "succeeded", startedAt: verdictAt,
    });
    await db.insert(workflowTransitionEvents).values({
      companyId: world.companyId, workflowRunId: world.workflowRunId, workflowStepRunId: world.stepRunId,
      issueId: world.issueId, heartbeatRunId: verdictRunId, executionGeneration: 2,
      eventType: "workflow_validation_verdict", layer: "workflow_validation",
      verdict: "pass", decision: "pass", reason: "workflow_api", createdAt: verdictAt,
      payload: { kind: "workflow_validation_verdict", verdict: "pass", executionGeneration: 2 },
    });

    const verdicts = await loadLatestValidationVerdicts(db, world.bindings);
    expect(verdicts.get(world.issueId)?.verdict).toBe("pass");
    expect(desiredValidationCheckStepStatus({ issueStatus: "done", latestVerdict: verdicts.get(world.issueId) })).toBe("completed");
  });

  it("Bug A2(b): accepts verdict with matching heartbeatRunId === checkoutRunId when createdAt < startedAt", async () => {
    const startedAt = new Date("2026-12-10T05:20:30.700Z");
    const verdictAt = new Date("2026-12-10T05:20:00.000Z");
    const checkoutRunId = randomUUID();
    const world = await seedQaWorld({ stepExecutionGeneration: 2, issueStartedAt: startedAt, issueCheckoutRunId: checkoutRunId });
    await db.insert(workflowTransitionEvents).values({
      companyId: world.companyId, workflowRunId: world.workflowRunId, workflowStepRunId: world.stepRunId,
      issueId: world.issueId, heartbeatRunId: checkoutRunId, executionGeneration: null,
      eventType: "workflow_validation_verdict", layer: "workflow_validation",
      verdict: "pass", decision: "pass", reason: "workflow_api", createdAt: verdictAt,
      payload: { kind: "workflow_validation_verdict", verdict: "pass" },
    });

    const verdicts = await loadLatestValidationVerdicts(db, world.bindings);
    expect(verdicts.get(world.issueId)?.verdict).toBe("pass");
    expect(desiredValidationCheckStepStatus({ issueStatus: "done", latestVerdict: verdicts.get(world.issueId) })).toBe("completed");
  });

  it("Bug A2(c): still rejects stale verdict from prior generation and different heartbeatRunId", async () => {
    const startedAt = new Date("2026-12-10T05:20:30.700Z");
    const staleAt = new Date("2026-12-10T05:19:00.000Z");
    const currentRunId = randomUUID();
    const priorRunId = randomUUID();
    const world = await seedQaWorld({ stepExecutionGeneration: 2, issueStartedAt: startedAt, issueCheckoutRunId: currentRunId });
    await db.insert(heartbeatRuns).values({
      id: priorRunId, companyId: world.companyId, agentId: world.agentId, issueId: world.issueId,
      status: "succeeded", startedAt: staleAt,
    });
    await db.insert(workflowTransitionEvents).values({
      companyId: world.companyId, workflowRunId: world.workflowRunId, workflowStepRunId: world.stepRunId,
      issueId: world.issueId, heartbeatRunId: priorRunId, executionGeneration: 1,
      eventType: "workflow_validation_verdict", layer: "workflow_validation",
      verdict: "pass", decision: "pass", reason: "workflow_api", createdAt: staleAt,
      payload: { kind: "workflow_validation_verdict", verdict: "pass", executionGeneration: 1 },
    });

    const verdicts = await loadLatestValidationVerdicts(db, world.bindings);
    expect(verdicts.get(world.issueId)).toBeUndefined();
    expect(desiredValidationCheckStepStatus({ issueStatus: "done", latestVerdict: verdicts.get(world.issueId) })).toBe("running");
  });

  it("Bug D: rejects board actor and agent without runId with 403 and writes zero verdict rows", async () => {
    const world = await seedQaWorld({
      issueStartedAt: new Date("2026-12-10T05:20:00.000Z"), issueStatus: "in_progress",
    });
    const boardApp = createApp(db, {
      type: "board", source: "local_implicit", userId: "board-user", isInstanceAdmin: true,
      companyIds: [world.companyId],
    });
    const boardRes = await request(boardApp)
      .post(`/api/issues/${world.issueId}/workflow/verdict`)
      .send({ verdict: "pass", reason: "Board attempt should fail closed" });
    expect(boardRes.status).toBe(403);
    expect(boardRes.body.error).toContain("active agent heartbeat run");

    const noRunAgentApp = createApp(db, {
      type: "agent", source: "agent_jwt", companyId: world.companyId, agentId: world.agentId,
    });
    const noRunRes = await request(noRunAgentApp)
      .post(`/api/issues/${world.issueId}/workflow/verdict`)
      .send({ verdict: "pass", reason: "Agent without runId should fail closed" });
    expect(noRunRes.status).toBe(403);

    const rows = await db.select().from(workflowTransitionEvents)
      .where(eq(workflowTransitionEvents.issueId, world.issueId));
    expect(rows).toHaveLength(0);
  });
});
