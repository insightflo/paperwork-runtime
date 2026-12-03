import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agents, companies, effectIntents, issues, missions, toolDefinitions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { workflowRoutes } from "../routes/workflows.js";
import { CMS_PUBLISH_EFFECT_KIND } from "../services/workflow/cms-publish-intent.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS } from "../services/workflow/checkpoint-model-flag.js";
import { continueCheckpointRun } from "../services/workflow/checkpoint-coarse-recovery.js";
import { invalidateStaleCheckpointConsumers } from "../services/workflow/checkpoint-stale-consumer.js";
import { processQueuedWorkflowToolStepRuns, setWorkflowToolStepExecutor, syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { workflowService } from "../services/workflow/engine.js";
import { createCascadeHarness } from "./helpers/failure-cascade-atomicity-fixture.js";

const T0 = new Date("2026-12-02T16:00:00.000Z");
const T1 = new Date("2026-12-02T16:35:00.000Z");
const T2 = new Date("2026-12-03T06:39:00.000Z");
const T3 = new Date("2026-12-03T07:00:00.000Z");

function setCanary(missionId: string | null) {
  if (missionId) process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS = missionId;
  else delete process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS;
}
function makeApp(db: unknown, companyId: string, actorType: "board" | "agent" = "board") {
  const x = express();
  x.use(express.json());
  x.use((req, _res, next) => {
    (req as any).actor = actorType === "board"
      ? { type: "board", userId: "board-user", companyIds: [companyId], source: "authenticated", isInstanceAdmin: true }
      : { type: "agent", agentId: randomUUID(), companyId, source: "agent_key" };
    next();
  });
  x.use("/api", workflowRoutes(db as never));
  x.use(errorHandler);
  return x;
}
async function stepRows(db: any, runId: string) {
  return db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));
}
async function seedSwitchWorld(db: any, opts?: {
  runStatus?: string; missionStatus?: string; buildAt?: Date; prescreenAt?: Date;
  qaCompletedAt?: Date | null; publishCompletedAt?: Date | null; prescreenRetryCount?: number;
}) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID(), runId = randomUUID();
  const buildAt = opts?.buildAt ?? T2, prescreenAt = opts?.prescreenAt ?? T1;
  await db.insert(companies).values({ id: companyId, name: "P062 Co", issuePrefix: `P6${companyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Switch 81a3e8c3", status: opts?.missionStatus ?? "active", startedAt: T0 });
  await db.insert(toolDefinitions).values([
    { companyId, name: "judgment", description: "prescreen", adapterType: "builtin", adapterConfig: {}, enabled: true },
    { companyId, name: "cms-publish", description: "publish", adapterType: "http", adapterConfig: { artifactContract: { schemaVersion: 1, role: "publication", inputs: [] } }, enabled: true },
    { companyId, name: "cms-verify", description: "verify", adapterType: "http", adapterConfig: {}, enabled: true },
  ]);
  const steps = [
    { id: "build", name: "Build", type: "agent", agentId, dependencies: [], conditionalDependencies: [{ stepId: "qa", when: "qa_request_changes", isBackEdge: true, maxIterations: 3 }] },
    { id: "prescreen", name: "Prescreen", type: "tool", toolNames: ["judgment"], dependencies: ["build"] },
    { id: "validate", name: "Validate", type: "agent", agentId, dependencies: [], conditionalDependencies: [{ stepId: "prescreen", when: "success" }] },
    { id: "qa", name: "QA", type: "agent", agentId, dependencies: ["validate"] },
    { id: "publish", name: "Publish", type: "tool", toolNames: ["cms-publish"], dependencies: ["qa"] },
    { id: "verify", name: "Verify", type: "tool", toolNames: ["cms-verify"], dependencies: ["publish"] },
  ];
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "service-report", stepsJson: steps });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId, missionId, status: opts?.runStatus ?? "running", triggeredBy: "test", createdAt: T0, startedAt: T0 });
  const buildIssueId = randomUUID();
  await db.insert(issues).values({ id: buildIssueId, companyId, missionId, identifier: `P6-${randomUUID().slice(0, 5)}`, title: "build", status: "done", completedAt: buildAt, originKind: "workflow_execution", originRunId: runId });
  const stepRunIds: Record<string, string> = {};
  const seedRows = [
    { stepId: "build", status: "completed", issueId: buildIssueId, completedAt: buildAt, metadata: {} },
    { stepId: "prescreen", status: "completed", issueId: null, completedAt: prescreenAt, retryCount: opts?.prescreenRetryCount ?? 0, metadata: { toolResult: { verdict: "stale" } } },
    { stepId: "validate", status: opts?.qaCompletedAt ? "completed" : "skipped", issueId: null, completedAt: opts?.qaCompletedAt ?? buildAt, metadata: opts?.qaCompletedAt ? {} : { controlFlowSkipped: true } },
    { stepId: "qa", status: opts?.qaCompletedAt ? "completed" : "skipped", issueId: null, completedAt: opts?.qaCompletedAt ?? buildAt, metadata: opts?.qaCompletedAt ? {} : { controlFlowSkipped: true } },
    { stepId: "publish", status: opts?.publishCompletedAt ? "completed" : "skipped", issueId: null, completedAt: opts?.publishCompletedAt ?? buildAt, lastDispatchRequestId: opts?.publishCompletedAt ? "pub-attempt-1" : null, metadata: opts?.publishCompletedAt ? {} : { controlFlowSkipped: true } },
    { stepId: "verify", status: "skipped", issueId: null, completedAt: buildAt, metadata: { controlFlowSkipped: true } },
  ];
  for (const r of seedRows) {
    const [inserted] = await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId: r.stepId, status: r.status, issueId: r.issueId,
      startedAt: T0, completedAt: r.completedAt, retryCount: r.retryCount ?? 0,
      lastDispatchRequestId: r.lastDispatchRequestId ?? null, metadata: r.metadata,
    }).returning({ id: workflowStepRuns.id });
    stepRunIds[r.stepId] = inserted!.id;
  }
  return { companyId, agentId, missionId, workflowId, runId, steps, stepRunIds };
}

describe("P0-62 stale completed consumer re-evaluation & safe reopen", () => {
  let owned: Awaited<ReturnType<typeof createCascadeHarness>>;
  beforeAll(async () => { owned = await createCascadeHarness(); }, 60000);
  afterAll(async () => { setCanary(null); setWorkflowToolStepExecutor(null); await owned?.close(); }, 60000);
  beforeEach(() => { setCanary(null); setWorkflowToolStepExecutor(null); });
  afterEach(() => { setCanary(null); setWorkflowToolStepExecutor(null); });

  it("T1: auto-sync invalidates stale prescreen on switch 81a3e8c3, clears 4 skips, runs prescreen, and converges", async () => {
    const w = await seedSwitchWorld(owned.db);
    setCanary(w.missionId);
    const executedTools: string[] = [];
    setWorkflowToolStepExecutor(async (req) => { executedTools.push(req.stepId); return { accepted: true }; });
    const res1 = await syncWorkflowRunState(owned.db, w.runId);
    expect(res1.status).toBe("running");
    const rows1 = await stepRows(owned.db, w.runId);
    const byStep1 = Object.fromEntries(rows1.map((r: any) => [r.stepId, r]));
    expect(byStep1.prescreen).toMatchObject({ status: "running", retryCount: 1, executionGeneration: 1 });
    expect(byStep1.prescreen.metadata?.toolQueue?.status).toBe("queued");
    expect(byStep1.prescreen.metadata).not.toHaveProperty("toolResult");
    await processQueuedWorkflowToolStepRuns(owned.db);
    expect(executedTools).toEqual(["prescreen"]);
    for (const id of ["validate", "qa", "publish", "verify"]) {
      expect(byStep1[id]).toMatchObject({ status: "pending", retryCount: 0 });
      expect(byStep1[id].metadata).not.toMatchObject({ controlFlowSkipped: true });
    }
    const events = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    expect(events.some((e: any) => e.eventType === "workflow_checkpoint_stale_consumer_reopened" && e.payload?.stepId === "prescreen")).toBe(true);
    await owned.db.update(workflowStepRuns).set({ status: "completed", completedAt: T3 }).where(eq(workflowStepRuns.id, w.stepRunIds.prescreen!));
    const res2 = await syncWorkflowRunState(owned.db, w.runId);
    expect(res2.status).toBe("running");
    const byStep2 = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    expect(byStep2.prescreen).toMatchObject({ status: "completed", retryCount: 1 });
    expect(byStep2.validate.issueId).toBeTruthy();
  }, 30000);

  it("T2: /resume (continueCheckpointRun) heals stuck switch 81a3e8c3 run and is idempotent on repeat", async () => {
    const w = await seedSwitchWorld(owned.db, { runStatus: "failed" });
    setCanary(w.missionId);
    setWorkflowToolStepExecutor(async () => ({ accepted: true }));
    const res1 = await request(makeApp(owned.db, w.companyId)).post(`/api/workflow-runs/${w.runId}/resume`).send({});
    expect(res1.status).toBe(200);
    const byStep = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    expect(byStep.build).toMatchObject({ status: "completed", retryCount: 0 });
    expect(byStep.prescreen).toMatchObject({ retryCount: 1 });
    for (const id of ["validate", "qa", "publish", "verify"]) expect(byStep[id]).toMatchObject({ status: "pending", retryCount: 0 });
    await owned.db.update(workflowStepRuns).set({ status: "pending" }).where(eq(workflowStepRuns.id, w.stepRunIds.prescreen!));
    const eventsBefore = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    const res2 = await request(makeApp(owned.db, w.companyId)).post(`/api/workflow-runs/${w.runId}/resume`).send({});
    expect(res2.status).toBe(200);
    const eventsAfter = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    expect(eventsAfter.filter((e: any) => e.eventType === "workflow_checkpoint_continue").length)
      .toBe(eventsBefore.filter((e: any) => e.eventType === "workflow_checkpoint_continue").length);
    expect((await stepRows(owned.db, w.runId)).find((r: any) => r.stepId === "prescreen")).toMatchObject({ retryCount: 1 });
  }, 30000);

  it("T3: POST /rerun on stale completed consumer returns 200, clears downstream skips, and is idempotent", async () => {
    const w = await seedSwitchWorld(owned.db, { runStatus: "running" });
    setCanary(w.missionId);
    const r1 = await request(makeApp(owned.db, w.companyId)).post(`/api/workflow-step-runs/${w.stepRunIds.prescreen}/rerun`).send({});
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ ok: true, idempotent: false, retryCount: 1 });
    const byStep = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    expect(byStep.prescreen.retryCount).toBe(1);
    for (const id of ["validate", "qa", "publish", "verify"]) expect(byStep[id]).toMatchObject({ status: "pending", retryCount: 0 });
    await owned.db.update(workflowStepRuns).set({ status: "pending" }).where(eq(workflowStepRuns.id, w.stepRunIds.prescreen!));
    const r2 = await request(makeApp(owned.db, w.companyId)).post(`/api/workflow-step-runs/${w.stepRunIds.prescreen}/rerun`).send({});
    expect(r2.status).toBe(200);
    expect(r2.body).toMatchObject({ ok: true, idempotent: true, retryCount: 1 });
  }, 30000);

  it("T4: P0-57 qa_request_changes back-edge does not mark build stale or allow loop reopen", async () => {
    const w = await seedSwitchWorld(owned.db, { buildAt: T0, prescreenAt: T1, qaCompletedAt: T2 });
    setCanary(w.missionId);
    await syncWorkflowRunState(owned.db, w.runId);
    await continueCheckpointRun(owned.db, { runId: w.runId, companyId: w.companyId, steps: w.steps as any });
    const r = await request(makeApp(owned.db, w.companyId)).post(`/api/workflow-step-runs/${w.stepRunIds.build}/rerun`).send({});
    expect(r.status).toBe(422);
    expect(r.body.error).toContain("checkpoint_rerun_status_not_reopenable: completed");
    expect((await stepRows(owned.db, w.runId)).find((x: any) => x.stepId === "build")).toMatchObject({ status: "completed", retryCount: 0 });
  }, 30000);

  it("T5: fresh completed step stays protected unless board supplies allowCompletedRerun=true", async () => {
    const w = await seedSwitchWorld(owned.db, { buildAt: T1, prescreenAt: T2 });
    setCanary(w.missionId);
    await syncWorkflowRunState(owned.db, w.runId);
    await continueCheckpointRun(owned.db, { runId: w.runId, companyId: w.companyId, steps: w.steps as any });
    expect((await stepRows(owned.db, w.runId)).find((x: any) => x.stepId === "prescreen")).toMatchObject({ status: "completed", retryCount: 0 });
    const rEmpty = await request(makeApp(owned.db, w.companyId, "board")).post(`/api/workflow-step-runs/${w.stepRunIds.prescreen}/rerun`).send({});
    expect(rEmpty.status).toBe(422);
    const rAgent = await request(makeApp(owned.db, w.companyId, "agent")).post(`/api/workflow-step-runs/${w.stepRunIds.prescreen}/rerun`).send({ allowCompletedRerun: true });
    expect(rAgent.status).toBe(422);
    const rBoard = await request(makeApp(owned.db, w.companyId, "board")).post(`/api/workflow-step-runs/${w.stepRunIds.prescreen}/rerun`).send({ allowCompletedRerun: true });
    expect(rBoard.status).toBe(200);
    expect(rBoard.body).toMatchObject({ ok: true, idempotent: false, retryCount: 1 });
  }, 30000);

  it("T6: already-published step is never reopened across sync, continue, or board override rerun", async () => {
    const w = await seedSwitchWorld(owned.db, { buildAt: T0, prescreenAt: T1, qaCompletedAt: T3, publishCompletedAt: T2 });
    setCanary(w.missionId);
    await owned.db.insert(effectIntents).values({
      companyId: w.companyId, effectKind: CMS_PUBLISH_EFFECT_KIND, effectId: `eff-${randomUUID()}`,
      anchorKey: "post-1", generationKey: "gen-1", paramsHash: "hash-1", status: "applied", attemptRunId: "pub-attempt-1",
    });
    await syncWorkflowRunState(owned.db, w.runId);
    await continueCheckpointRun(owned.db, { runId: w.runId, companyId: w.companyId, steps: w.steps as any });
    const r = await request(makeApp(owned.db, w.companyId, "board")).post(`/api/workflow-step-runs/${w.stepRunIds.publish}/rerun`).send({ allowCompletedRerun: true });
    expect(r.status).toBe(422);
    expect(r.body.error).toContain("checkpoint_rerun_published_step_not_reopenable");
    expect((await stepRows(owned.db, w.runId)).find((x: any) => x.stepId === "publish")).toMatchObject({ status: "completed", retryCount: 0 });
  }, 30000);

  it("T7: enforces P0-33 terminal mission, P0-46 completed-run fence, and CHECKPOINT_MAX_STEP_ATTEMPTS cap", async () => {
    const wTerm = await seedSwitchWorld(owned.db, { runStatus: "failed", missionStatus: "completed" });
    setCanary(wTerm.missionId);
    const rTerm = await request(makeApp(owned.db, wTerm.companyId)).post(`/api/workflow-step-runs/${wTerm.stepRunIds.prescreen}/rerun`).send({});
    expect(rTerm.status).toBe(409);
    expect(rTerm.body.error).toContain("checkpoint_mission_terminal_reopen_rejected");
    await expect(continueCheckpointRun(owned.db, { runId: wTerm.runId, companyId: wTerm.companyId, steps: wTerm.steps as any })).rejects.toThrow("checkpoint_mission_terminal_reopen_rejected");
    expect((await invalidateStaleCheckpointConsumers(owned.db, {
      run: (await owned.db.select().from(workflowRuns).where(eq(workflowRuns.id, wTerm.runId)))[0]!,
      steps: wTerm.steps as any, stepRuns: await stepRows(owned.db, wTerm.runId),
    })).reopenedStepRunIds).toEqual([]);

    const wSup = await seedSwitchWorld(owned.db, { runStatus: "failed", missionStatus: "active" });
    setCanary(wSup.missionId);
    const newerRunId = randomUUID();
    await owned.db.insert(workflowRuns).values({
      id: newerRunId, workflowId: wSup.workflowId, companyId: wSup.companyId, missionId: wSup.missionId,
      status: "completed", triggeredBy: "test", createdAt: T3, startedAt: T3, completedAt: T3,
    });
    const rSup = await request(makeApp(owned.db, wSup.companyId)).post(`/api/workflow-step-runs/${wSup.stepRunIds.prescreen}/rerun`).send({});
    expect(rSup.status).toBe(409);
    expect(rSup.body.error).toContain("checkpoint_mission_completed_run_fence_rejected");
    await expect(continueCheckpointRun(owned.db, { runId: wSup.runId, companyId: wSup.companyId, steps: wSup.steps as any })).rejects.toThrow("checkpoint_mission_completed_run_fence_rejected");

    const wCap = await seedSwitchWorld(owned.db, { prescreenRetryCount: CHECKPOINT_MAX_STEP_ATTEMPTS });
    setCanary(wCap.missionId);
    const inv = await invalidateStaleCheckpointConsumers(owned.db, {
      run: (await owned.db.select().from(workflowRuns).where(eq(workflowRuns.id, wCap.runId)))[0]!,
      steps: wCap.steps as any, stepRuns: await stepRows(owned.db, wCap.runId),
    });
    expect(inv.reopenedStepRunIds).toEqual([]);
    expect(inv.cappedStepRunIds).toEqual([wCap.stepRunIds.prescreen]);
    const rCap = await request(makeApp(owned.db, wCap.companyId)).post(`/api/workflow-step-runs/${wCap.stepRunIds.prescreen}/rerun`).send({});
    expect(rCap.status).toBe(422);
    expect(rCap.body.error).toContain("checkpoint_step_attempt_cap_exceeded");
  }, 30000);

  it("T8: default-OFF checkpoint flag preserves legacy behavior across sync, resume, and rerun", async () => {
    const w = await seedSwitchWorld(owned.db, { runStatus: "failed" });
    setCanary(null);
    setWorkflowToolStepExecutor(async () => ({ accepted: true }));
    await syncWorkflowRunState(owned.db, w.runId);
    await workflowService.resumeRun(owned.db, { runId: w.runId, companyId: w.companyId });
    const r = await request(makeApp(owned.db, w.companyId)).post(`/api/workflow-step-runs/${w.stepRunIds.prescreen}/rerun`).send({});
    expect(r.status).toBe(422);
    const byStep = Object.fromEntries((await stepRows(owned.db, w.runId)).map((x: any) => [x.stepId, x]));
    expect(byStep.prescreen).toMatchObject({ status: "completed", retryCount: 0 });
    expect(byStep.validate).toMatchObject({ status: "skipped" });
  }, 30000);

  it("T9: generic workflow.external_effect intent protects completed non-publication step from stale reopen", async () => {
    const w = await seedSwitchWorld(owned.db, { buildAt: T2, prescreenAt: T1 });
    setCanary(w.missionId);
    await owned.db.update(workflowStepRuns).set({ lastDispatchRequestId: "ext-attempt-1" }).where(eq(workflowStepRuns.id, w.stepRunIds.prescreen!));
    await owned.db.insert(effectIntents).values({
      companyId: w.companyId, effectKind: "workflow.external_effect", effectId: `eff-${randomUUID()}`,
      anchorKey: "ext-1", generationKey: "gen-1", paramsHash: "hash-ext-1", status: "applied", attemptRunId: "ext-attempt-1",
    });
    await syncWorkflowRunState(owned.db, w.runId);
    await continueCheckpointRun(owned.db, { runId: w.runId, companyId: w.companyId, steps: w.steps as any });
    const r = await request(makeApp(owned.db, w.companyId, "board")).post(`/api/workflow-step-runs/${w.stepRunIds.prescreen}/rerun`).send({ allowCompletedRerun: true });
    expect(r.status).toBe(422);
    expect(r.body.error).toContain("checkpoint_rerun_published_step_not_reopenable");
    expect((await stepRows(owned.db, w.runId)).find((x: any) => x.stepId === "prescreen")).toMatchObject({ status: "completed", retryCount: 0 });
  }, 30000);
});
