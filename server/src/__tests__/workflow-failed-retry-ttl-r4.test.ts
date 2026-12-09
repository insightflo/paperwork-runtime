import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MissionOwnerDecisionSubmit } from "@paperwork/shared";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedBoundaryIntegrationRun } from "./helpers/run-terminal-boundary-integration-fixtures.js";
import { insertFrozenWorkflowRun } from "./helpers/frozen-workflow-run.js";
import { errorHandler } from "../middleware/index.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { publishLiveEvent } from "../services/live-events.js";
import { applyWorkflowStepRetryPass } from "../services/workflow/workflow-step-retry-pass.js";
import { deferCheckpointReconcilerIfRetained } from "../services/workflow/checkpoint-pause-retention.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const retryMetadata = () => ({
  state: "waiting", retryNumber: 1, maxRetries: 2, nextEligibleAt: new Date().toISOString(),
  sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: "prior failure",
});
const bytesMetadata = {
  toolInvocation: {
    workProductSelectorDiagnostic: {
      schemaVersion: "workflow.workproduct-selector-diagnostic.v1",
      kind: "bytes_mismatch", sha256Mismatch: true, byteSizeMismatch: false,
    },
  },
};

describeDb("workflow failed retry cleanup and structured checkpoint TTL exclusion", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("failed-retry-ttl-r4-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    delete process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS;
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });
  beforeEach(() => { delete process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS; });

  async function seedRetryWorld(type = "agent") {
    const ids = { companyId: randomUUID(), agentId: randomUUID(), missionId: randomUUID(), workflowId: randomUUID(), runId: randomUUID(), issueId: randomUUID() };
    await db.insert(companies).values({ id: ids.companyId, name: "RetryCo", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: ids.agentId, companyId: ids.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: ids.missionId, companyId: ids.companyId, ownerAgentId: ids.agentId, title: "Retry", status: "active" });
    const definitionStep = {
      id: "step", type, agentId: type === "agent" ? ids.agentId : undefined,
      targetWorkflowId: type === "workflow" ? randomUUID() : undefined,
      onFailure: "retry", maxRetries: 2, graphRetryDelaySeconds: 0,
    };
    await db.insert(workflowDefinitions).values({ id: ids.workflowId, companyId: ids.companyId, name: "Retry WF", stepsJson: [definitionStep] });
    await db.insert(workflowRuns).values({ id: ids.runId, workflowId: ids.workflowId, companyId: ids.companyId, missionId: ids.missionId, status: "failed", triggeredBy: "test" });
    if (type === "agent") await db.insert(issues).values({ id: ids.issueId, companyId: ids.companyId, missionId: ids.missionId, title: "Step issue", status: "in_progress", assigneeAgentId: ids.agentId, originKind: "workflow_execution" });
    const [stepRun] = await db.insert(workflowStepRuns).values({
      workflowRunId: ids.runId, stepId: "step", issueId: type === "agent" ? ids.issueId : null,
      status: "failed", completedAt: new Date(), lastDispatchErrorSummary: "failed", metadata: { workflowRetry: retryMetadata() },
    }).returning();
    const steps = [definitionStep] as unknown as WorkflowStep[];
    return { ...ids, stepRun, steps };
  }
  async function runRetryPass(world: Awaited<ReturnType<typeof seedRetryWorld>>) {
    return applyWorkflowStepRetryPass({
      db,
      context: { run: { id: world.runId, companyId: world.companyId, status: "failed" }, steps: world.steps },
      stepRuns: [world.stepRun], validationVerdictsByIssueId: new Map(),
    });
  }
  async function stepMetadata(stepRunId: string) {
    const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return row.metadata as Record<string, unknown>;
  }

  it("clears stale waiting workflowRetry under active recovery, preserves dispatching, and leaves workflow children untouched", async () => {
    const world = await seedRetryWorld();
    await db.insert(heartbeatRuns).values({ companyId: world.companyId, agentId: world.agentId, issueId: world.issueId, status: "running" });
    await runRetryPass(world);
    const metadata = await stepMetadata(world.stepRun.id);
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryAttempts).toHaveLength(1);

    const dispatching = await seedRetryWorld();
    const dispatchingMetadata = {
      workflowRetry: { ...retryMetadata(), state: "dispatching" },
      workflowRetryDispatchingAt: new Date().toISOString(),
    };
    await db.update(workflowStepRuns).set({ metadata: dispatchingMetadata })
      .where(eq(workflowStepRuns.id, dispatching.stepRun.id));
    await db.insert(heartbeatRuns).values({ companyId: dispatching.companyId, agentId: dispatching.agentId, issueId: dispatching.issueId, status: "running" });
    await runRetryPass({ ...dispatching, stepRun: { ...dispatching.stepRun, metadata: dispatchingMetadata } });
    const preserved = await stepMetadata(dispatching.stepRun.id);
    expect(preserved.workflowRetry).toEqual(expect.objectContaining({ state: "dispatching", retryNumber: 1 }));
    expect(preserved.workflowRetryAttempts).toBeUndefined();
    expect(preserved.workflowRetryDispatchingAt).toBe(dispatchingMetadata.workflowRetryDispatchingAt);

    const child = await seedRetryWorld("workflow");
    const before = await stepMetadata(child.stepRun.id);
    await runRetryPass(child);
    expect(await stepMetadata(child.stepRun.id)).toEqual(before);
  }, 30000);

  it("clears stale workflowRetry when an eligible retry is not scheduled", async () => {
    const world = await seedRetryWorld();
    await db.insert(workflowTransitionEvents).values({
      companyId: world.companyId, workflowRunId: world.runId, workflowStepRunId: world.stepRun.id,
      eventType: "workflow_step_retry_scheduled", layer: "workflow_retry", idempotencyKey: `workflow-step-retry:${world.stepRun.id}:1`, payload: {},
    });
    await runRetryPass(world);
    const metadata = await stepMetadata(world.stepRun.id);
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryAttempts).toHaveLength(1);
  }, 30000);

  async function seedCheckpointWorld(metadata: Record<string, unknown>) {
    const world = await seedBoundaryIntegrationRun(db, {
      runStatus: "running",
      steps: [
        { stepId: "failed", status: "failed", metadata },
        { stepId: "pending", status: "pending", dependencies: ["failed"] },
      ],
    });
    process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS = world.missionId;
    return world;
  }
  async function deferFor(world: Awaited<ReturnType<typeof seedCheckpointWorld>>) {
    const pending = [{ id: world.stepRunIdsByStep.pending!, status: "pending" }];
    return deferCheckpointReconcilerIfRetained(db, {
      run: { id: world.runId, companyId: world.companyId, missionId: world.missionId, startedAt: new Date() },
      stepRows: pending, pendingStepRows: pending, kind: "stuck", now: new Date(),
    });
  }

  it("does not hold a run for the 72h TTL when a failed step has structured bytes_mismatch metadata", async () => {
    const world = await seedCheckpointWorld(bytesMetadata);
    expect(await deferFor(world)).toBeNull();
    const events = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, world.runId));
    expect(events.filter((event) => event.eventType === "checkpoint_reconciler_deferred")).toHaveLength(0);
  }, 30000);

  it("still defers when bytes_mismatch appears only as free text", async () => {
    const world = await seedCheckpointWorld({ toolInvocation: { dispatchError: "operator_note_x_bytes_mismatch" } });
    expect(await deferFor(world)).toMatchObject({ action: "deferred" });
  }, 30000);

  async function scheduleWorld() {
    const w = { companyId: randomUUID(), agentId: randomUUID(), missionId: randomUUID(), issueId: randomUUID(), runId: randomUUID(), workflowId: randomUUID(), workflowRunId: randomUUID(), terminalDecisionId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "Horizon", issuePrefix: randomUUID(), timezone: "Asia/Seoul" });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(workflowDefinitions).values({ id: w.workflowId, companyId: w.companyId, name: "Daily", status: "active", schedule: "0 6 * * *", timezone: "Asia/Seoul", stepsJson: [{ id: "collect", name: "Collect", agentId: w.agentId, dependencies: [] }] });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.agentId, title: "Horizon", status: "active" });
    await db.insert(issues).values({ id: w.issueId, companyId: w.companyId, missionId: w.missionId, title: "Owner action", status: "in_progress", assigneeAgentId: w.agentId, originKind: "mission_main_executor_oversight" });
    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: checkoutRunId, companyId: w.companyId, agentId: w.agentId, issueId: w.issueId, status: "succeeded" },
      { id: w.runId, companyId: w.companyId, agentId: w.agentId, issueId: w.issueId, status: "running" },
    ]);
    await db.update(issues).set({ checkoutRunId }).where(eq(issues.id, w.issueId));
    await insertFrozenWorkflowRun(db, { id: w.workflowRunId, workflowId: w.workflowId, companyId: w.companyId, missionId: w.missionId, triggeredBy: "scheduler", status: "failed" });
    await db.update(workflowRuns).set({ triggerSource: "schedule", runDate: "2026-11-21", createdAt: new Date() }).where(eq(workflowRuns.id, w.workflowRunId));
    await db.insert(workflowTerminalDecisions).values({ id: w.terminalDecisionId, companyId: w.companyId, workflowRunId: w.workflowRunId, decidedAuthorityVersion: 0, decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test" });
    await db.insert(workflowStepRuns).values({ workflowRunId: w.workflowRunId, stepId: "collect", status: "failed", metadata: bytesMetadata });
    return w;
  }
  function ownerApp(w: Awaited<ReturnType<typeof scheduleWorld>>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: w.agentId, companyId: w.companyId, runId: w.runId, isHermesOpsLiaison: false, hermesOpsMode: "advisor" };
      next();
    });
    app.use("/api", workflowAgentApiRoutes(db));
    app.use(errorHandler);
    return app;
  }
  async function postOwner(w: Awaited<ReturnType<typeof scheduleWorld>>, key: string) {
    const body: MissionOwnerDecisionSubmit = { decision: "request_input", reason: "blocked", nextAction: "확인", evidence: "원천", humanRequest: { schemaVersion: 1, requestKey: key, expectedCurrentLifetimeId: null } };
    return request(ownerApp(w)).post(`/api/issues/${w.issueId}/owner-recovery/decision`).send({
      ...body,
      evidence: JSON.stringify({ schemaVersion: 1, exhausted: true, cause: "mission_recovery_record", attemptCount: 0, lastFailureCause: "terminal", evidenceRef: { kind: "terminal_decision", id: w.terminalDecisionId } }),
    });
  }
  async function addSeriesRun(w: Awaited<ReturnType<typeof scheduleWorld>>, status: string, createdAt = new Date(Date.now() + 60_000)) {
    const missionId = randomUUID();
    await db.insert(missions).values({ id: missionId, companyId: w.companyId, ownerAgentId: w.agentId, title: "Series", status: "active" });
    await db.insert(workflowRuns).values({ id: randomUUID(), workflowId: w.workflowId, companyId: w.companyId, missionId, triggeredBy: "scheduler", triggerSource: "schedule", runDate: "2026-11-22", status, createdAt });
  }

  it("allows a failed bytes_mismatch anchor when consecutiveFailures is zero without a healthy running superseder", async () => {
    const w = await scheduleWorld();
    await addSeriesRun(w, "completed");
    const res = await postOwner(w, "cycle-zero-bytes");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }, 30000);

  it("keeps a superseded failed bytes_mismatch anchor blocked under a newer healthy running run", async () => {
    const w = await scheduleWorld();
    await addSeriesRun(w, "running");
    const res = await postOwner(w, "superseded-bytes");
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details.code).toBe("mission_owner_premature_human_submission");
  }, 30000);

  it("keeps fail-closed supersession when the anchor is outside the schedule lookback", async () => {
    const w = await scheduleWorld();
    const base = Date.now() + 60_000;
    for (let i = 0; i < 10; i += 1) {
      await addSeriesRun(w, i === 9 ? "running" : "completed", new Date(base + i * 1_000));
    }
    const res = await postOwner(w, "outside-lookback-superseded");
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details.code).toBe("mission_owner_premature_human_submission");
  }, 30000);
});
