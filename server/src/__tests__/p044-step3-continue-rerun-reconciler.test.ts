import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { workflowDefinitions, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { workflowRoutes } from "../routes/workflows.js";
import { workflowService } from "../services/workflow/engine.js";
import { settleStuckFailureCascade } from "../services/workflow/failure-cascade-finalization.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS } from "../services/workflow/checkpoint-model-flag.js";
import { seedBoundaryIntegrationRun } from "./helpers/run-terminal-boundary-integration-fixtures.js";
import { createCascadeHarness, observe } from "./helpers/failure-cascade-atomicity-fixture.js";

function canary(missionId: string | null) {
  if (missionId) process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS = missionId;
  else delete process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS;
}
function app(db: unknown, companyId: string) {
  const x = express();
  x.use(express.json());
  x.use((req, _res, next) => {
    (req as any).actor = { type: "board", userId: "board-user", companyIds: [companyId], source: "authenticated", isInstanceAdmin: true };
    next();
  });
  x.use("/api", workflowRoutes(db as never));
  x.use(errorHandler);
  return x;
}
async function rows(db: any, runId: string) {
  return db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));
}
async function seedCheckpointRun(db: any, runStatus = "failed") {
  const world = await seedBoundaryIntegrationRun(db, {
    runStatus,
    steps: [
      { stepId: "checkpoint", status: "completed", issueStatus: "done" },
      { stepId: "produce", status: "failed", issueStatus: "blocked", dependencies: ["checkpoint"] },
      { stepId: "publish", status: "skipped", dependencies: ["produce"], metadata: { failureCascadeSkipped: true } },
    ],
  });
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, world.workflowId));
  await db.update(workflowDefinitions).set({
    stepsJson: definition.stepsJson.map((step: any) => ({ ...step, agentId: undefined, agentName: undefined })),
  }).where(eq(workflowDefinitions.id, world.workflowId));
  return world;
}

describe("P0-44 step 3 checkpoint continue/rerun/reconciler", () => {
  let owned: Awaited<ReturnType<typeof createCascadeHarness>>;
  beforeAll(async () => { owned = await createCascadeHarness(); }, 60000);
  afterAll(async () => { canary(null); await owned?.close(); }, 60000);
  beforeEach(() => canary(null));

  it("universal resumeRun runs continueCheckpointRun without canary env, reopening failed/skipped while keeping completed checkpoint", async () => {
    const world = await seedCheckpointRun(owned.db);
    await workflowService.resumeRun(owned.db, { runId: world.runId, companyId: world.companyId });
    const after = await rows(owned.db, world.runId);
    expect(after.find((row: any) => row.stepId === "checkpoint")).toMatchObject({ status: "completed" });
    expect(after.find((row: any) => row.stepId === "produce")).toMatchObject({ status: "pending", retryCount: 1 });
    expect(after.find((row: any) => row.stepId === "publish")).toMatchObject({ status: "pending", retryCount: 0 });
  }, 30000);

  it("canary continue reopens failed and skipped remainder, preserves completed checkpoint, and is idempotent", async () => {
    const world = await seedCheckpointRun(owned.db);
    canary(world.missionId);
    await workflowService.resumeRun(owned.db, { runId: world.runId, companyId: world.companyId });
    let after = await rows(owned.db, world.runId);
    expect(after.find((row: any) => row.stepId === "checkpoint")).toMatchObject({ status: "completed" });
    expect(after.find((row: any) => row.stepId === "produce")).toMatchObject({ status: "pending", retryCount: 1 });
    expect(after.find((row: any) => row.stepId === "publish")).toMatchObject({ status: "pending", retryCount: 0 });
    expect(after.find((row: any) => row.stepId === "publish").metadata).not.toMatchObject({ failureCascadeSkipped: true });
    const eventsBefore = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, world.runId));
    await workflowService.resumeRun(owned.db, { runId: world.runId, companyId: world.companyId });
    after = await rows(owned.db, world.runId);
    expect(after.find((row: any) => row.stepId === "produce")).toMatchObject({ status: "pending", retryCount: 1 });
    const eventsAfter = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, world.runId));
    expect(eventsAfter.length).toBe(eventsBefore.length);
  }, 30000);

  it("universal /rerun accepts skipped steps without canary env and increments retryCount", async () => {
    const world = await seedCheckpointRun(owned.db);
    const res = await request(app(owned.db, world.companyId)).post(`/api/workflow-step-runs/${world.stepRunIdsByStep.publish!}/rerun`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, idempotent: false, status: "pending", retryCount: 1 });
    expect((await rows(owned.db, world.runId)).find((row: any) => row.stepId === "publish")).toMatchObject({ status: "pending", retryCount: 1 });
  }, 30000);

  it("canary /rerun accepts skipped, increments retryCount, then returns idempotent 200 for pending", async () => {
    const world = await seedCheckpointRun(owned.db);
    canary(world.missionId);
    const skippedId = world.stepRunIdsByStep.publish!;
    const first = await request(app(owned.db, world.companyId)).post(`/api/workflow-step-runs/${skippedId}/rerun`).send({});
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, idempotent: false, status: "pending", retryCount: 1 });
    expect((await rows(owned.db, world.runId)).find((row: any) => row.stepId === "publish")).toMatchObject({ status: "pending", retryCount: 1 });
    const second = await request(app(owned.db, world.companyId)).post(`/api/workflow-step-runs/${skippedId}/rerun`).send({});
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ ok: true, idempotent: true, status: "pending", retryCount: 1 });
    expect((await rows(owned.db, world.runId)).find((row: any) => row.stepId === "publish")).toMatchObject({ retryCount: 1 });
  }, 30000);

  it("canary /rerun rejects at the finite checkpoint attempt cap", async () => {
    const world = await seedCheckpointRun(owned.db);
    canary(world.missionId);
    await owned.db.update(workflowStepRuns).set({ retryCount: CHECKPOINT_MAX_STEP_ATTEMPTS })
      .where(eq(workflowStepRuns.id, world.stepRunIdsByStep.publish!));
    const res = await request(app(owned.db, world.companyId)).post(`/api/workflow-step-runs/${world.stepRunIdsByStep.publish}/rerun`).send({});
    expect(res.status).toBe(422);
    expect(res.body.error).toContain("checkpoint_step_attempt_cap_exceeded");
    expect((await rows(owned.db, world.runId)).find((row: any) => row.stepId === "publish")).toMatchObject({
      status: "skipped", retryCount: CHECKPOINT_MAX_STEP_ATTEMPTS,
    });
  }, 30000);

  it("canary reconciler defers pending settlement inside pause TTL with a structured reason", async () => {
    const world = await seedCheckpointRun(owned.db, "running");
    canary(world.missionId);
    await owned.db.update(workflowStepRuns).set({ status: "pending", completedAt: null })
      .where(eq(workflowStepRuns.id, world.stepRunIdsByStep.publish!));
    const observed = await observe(owned.db, world, "stuck-on");
    const result = await settleStuckFailureCascade(owned.db, {
      run: observed.run, pendingSteps: observed.pending,
      boundaryStepRuns: observed.steps, boundaryEnabled: true,
    });
    expect(result).toMatchObject({ action: "deferred" });
    expect(result?.reason).toContain("safety_net_not_fired_reason=checkpoint_pause_retained");
    const after = await rows(owned.db, world.runId);
    expect(after.find((row: any) => row.stepId === "publish")).toMatchObject({ status: "pending" });
    const events = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, world.runId));
    expect(events.some((event: any) => event.eventType === "checkpoint_reconciler_deferred"
      && event.payload?.safety_net_not_fired_reason === "checkpoint_pause_retained")).toBe(true);
  }, 30000);

  it("default OFF reconciler force-settles pending steps as before", async () => {
    const world = await seedCheckpointRun(owned.db, "running");
    await owned.db.update(workflowStepRuns).set({ status: "pending", completedAt: null })
      .where(eq(workflowStepRuns.id, world.stepRunIdsByStep.publish!));
    const observed = await observe(owned.db, world, "stuck-on");
    const result = await settleStuckFailureCascade(owned.db, {
      run: observed.run, pendingSteps: observed.pending,
      boundaryStepRuns: observed.steps, boundaryEnabled: true,
    });
    expect(result).toMatchObject({ action: "recovered" });
    expect((await rows(owned.db, world.runId)).find((row: any) => row.stepId === "publish").status).not.toBe("pending");
  }, 30000);
});
