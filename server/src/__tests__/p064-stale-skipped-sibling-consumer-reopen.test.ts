import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agents, companies, effectIntents, instanceSettings, issues, missions, toolDefinitions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { workflowRoutes } from "../routes/workflows.js";
import { CMS_PUBLISH_EFFECT_KIND } from "../services/workflow/cms-publish-intent.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS } from "../services/workflow/checkpoint-model-flag.js";
import { continueCheckpointRun } from "../services/workflow/checkpoint-coarse-recovery.js";
import { invalidateStaleCheckpointConsumers } from "../services/workflow/checkpoint-stale-consumer.js";
import { hasAnyStaleSkippedCandidate } from "../services/workflow/checkpoint-stale-skip.js";
import {
  completeWorkflowToolStepFromResult, processQueuedWorkflowToolStepRuns,
  setWorkflowToolStepExecutor, syncWorkflowRunState,
} from "../services/workflow/dag-engine.js";
import { createCascadeHarness } from "./helpers/failure-cascade-atomicity-fixture.js";

const T0 = new Date("2026-12-02T16:35:10.000Z");
const T1 = new Date("2026-12-02T17:04:22.000Z");
const T2 = new Date("2026-12-03T06:46:42.000Z");
const T3 = new Date("2026-12-03T09:07:53.000Z");

function setCanary(missionId: string | null) {
  if (missionId) process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS = missionId;
  else delete process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS;
}
function makeApp(db: unknown, companyId: string) {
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
async function stepRows(db: any, runId: string) {
  return db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));
}
async function seedOnboardingFork(db: any, opts?: {
  runStatus?: string; missionStatus?: string; buildAt?: Date; buildDispatchReadyAt?: Date | null; buildIssueLess?: boolean;
  prescreenStatus?: string; prescreenAt?: Date | null; qaStatus?: string; qaAt?: Date | null; qaRetryCount?: number;
  publishStatus?: string; publishAt?: Date | null; verifyStatus?: string; verifyAt?: Date | null; publicationContract?: boolean; includeIfBranch?: boolean; ifAt?: Date;
}) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID(), runId = randomUUID();
  const buildAt = opts?.buildAt ?? T2, prescreenAt = opts?.prescreenAt === undefined ? T3 : opts.prescreenAt;
  const qaAt = opts?.qaAt === undefined ? T1 : opts.qaAt, publishAt = opts?.publishAt === undefined ? T1 : opts.publishAt;
  await db.insert(companies).values({ id: companyId, name: "P064 Co", issuePrefix: `P4${companyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Switch 81a3e8c3", status: opts?.missionStatus ?? "active", startedAt: T0 });
  await db.insert(toolDefinitions).values([
    { companyId, name: "judgment", description: "prescreen", adapterType: "builtin", adapterConfig: {}, enabled: true },
    { companyId, name: "manual-onboarding-qa", description: "qa", adapterType: "builtin", adapterConfig: {}, enabled: true },
    { companyId, name: "manual-onboarding-publish", description: "pub", adapterType: "http", adapterConfig: opts?.publicationContract ? { artifactContract: { schemaVersion: 1, role: "publication", inputs: [] } } : {}, enabled: true },
    { companyId, name: "manual-onboarding-verify", description: "ver", adapterType: "http", adapterConfig: {}, enabled: true },
  ]);
  const steps: any[] = [
    { id: "build", name: "Build", type: "agent", agentId, dependencies: [], conditionalDependencies: [{ stepId: "qa", when: "qa_request_changes", isBackEdge: true, maxIterations: 2 }] },
    { id: "prescreen", name: "Prescreen", type: "tool", toolNames: ["judgment"], dependencies: ["build"] },
    { id: "validate", name: "Validate", type: "agent", agentId, dependencies: [], conditionalDependencies: [{ stepId: "build", when: "qa_request_changes" }] },
    { id: "qa", name: "QA", type: "tool", qaType: "action", toolNames: ["manual-onboarding-qa"], dependencies: ["build"], conditionalDependencies: [{ stepId: "verify", when: "qa_request_changes", isBackEdge: true, maxIterations: 2 }] },
    { id: "publish", name: "Publish", type: "tool", toolNames: ["manual-onboarding-publish"], dependencies: ["qa"] },
    { id: "verify", name: "Verify", type: "tool", qaType: "delivery", toolNames: ["manual-onboarding-verify"], dependencies: ["publish"] },
  ];
  if (opts?.includeIfBranch) {
    steps.push(
      { id: "ifNode", name: "If", type: "if", dependencies: ["build"] },
      { id: "branchTrue", name: "True", type: "tool", toolNames: ["judgment"], dependencies: [], conditionalDependencies: [{ stepId: "ifNode", when: "condition_true" }] },
      { id: "branchFalse", name: "False", type: "tool", toolNames: ["judgment"], dependencies: [], conditionalDependencies: [{ stepId: "ifNode", when: "condition_false" }] },
    );
  }
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "service-onboarding", stepsJson: steps });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId, missionId, status: opts?.runStatus ?? "running", triggeredBy: "test", createdAt: T0, startedAt: T0 });
  const buildIssueId = randomUUID();
  await db.insert(issues).values({ id: buildIssueId, companyId, missionId, identifier: `P4-${randomUUID().slice(0, 5)}`, title: "build", status: "done", completedAt: buildAt, originKind: "workflow_execution", originRunId: runId });
  const stepRunIds: Record<string, string> = {};
  const seedRows: any[] = [
    { stepId: "build", status: "completed", issueId: opts?.buildIssueLess ? null : buildIssueId, startedAt: T0, completedAt: buildAt, dispatchReadyAt: opts?.buildDispatchReadyAt === undefined ? buildAt : opts.buildDispatchReadyAt, metadata: {} },
    { stepId: "prescreen", status: opts?.prescreenStatus ?? "completed", startedAt: T0, completedAt: prescreenAt, metadata: opts?.prescreenStatus === "running" ? {} : { toolResult: { data: { answers: [{ overall: "needs_full_review" }] } } } },
    { stepId: "validate", status: "skipped", startedAt: null, completedAt: T0, statusTransitionVersion: 1, metadata: { controlFlowSkipped: true } },
    { stepId: "qa", status: opts?.qaStatus ?? "skipped", startedAt: null, completedAt: qaAt, retryCount: opts?.qaRetryCount ?? 0, statusTransitionVersion: 7, metadata: { controlFlowSkipped: true } },
    { stepId: "publish", status: opts?.publishStatus ?? "skipped", startedAt: opts?.publishStatus === "completed" ? T0 : null, completedAt: publishAt, lastDispatchRequestId: opts?.publishStatus === "completed" ? "pub-attempt-1" : null, statusTransitionVersion: 1, metadata: opts?.publishStatus === "completed" ? {} : { controlFlowSkipped: true } },
    { stepId: "verify", status: opts?.verifyStatus ?? "skipped", startedAt: opts?.verifyStatus === "completed" ? T0 : null, completedAt: opts?.verifyAt ?? T1, statusTransitionVersion: 1, metadata: opts?.verifyStatus === "completed" ? {} : { controlFlowSkipped: true } },
  ];
  if (opts?.includeIfBranch) {
    seedRows.push(
      { stepId: "ifNode", status: "completed", startedAt: T0, completedAt: opts.ifAt ?? T3, metadata: { controlNodeResult: { nodeType: "if", outcome: "condition_true", evaluatedAt: (opts.ifAt ?? T3).toISOString(), conditionCount: 1, combinator: "all", sourceSummary: [{ stepId: "build", title: "build.json", path: "$.ok" }] } } },
      { stepId: "branchTrue", status: "skipped", startedAt: null, completedAt: T1, statusTransitionVersion: 3, metadata: { controlFlowSkipped: true } },
      { stepId: "branchFalse", status: "skipped", startedAt: null, completedAt: T1, statusTransitionVersion: 1, metadata: { controlFlowSkipped: true } },
    );
  }
  for (const r of seedRows) {
    const [inserted] = await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId: r.stepId, status: r.status, issueId: r.issueId ?? null,
      startedAt: r.startedAt, completedAt: r.completedAt, dispatchReadyAt: r.dispatchReadyAt ?? null,
      retryCount: r.retryCount ?? 0, statusTransitionVersion: r.statusTransitionVersion ?? 0,
      lastDispatchRequestId: r.lastDispatchRequestId ?? null, metadata: r.metadata,
    }).returning({ id: workflowStepRuns.id });
    stepRunIds[r.stepId] = inserted!.id;
  }
  // Exact switch 81a3e8c3 QA history: 2 prior back-edge rework failures + 1 control-flow skip (rowEvents.length === 3).
  await db.insert(workflowTransitionEvents).values([
    { companyId, missionId, workflowRunId: runId, workflowStepRunId: stepRunIds.qa, eventType: "workflow_step_status_transition", layer: "workflow_tool_result", fromStatus: "running", toStatus: "failed", idempotencyKey: `qa-ev2-${runId}`, payload: { transitionVersion: 2 } },
    { companyId, missionId, workflowRunId: runId, workflowStepRunId: stepRunIds.qa, eventType: "workflow_step_status_transition", layer: "workflow_tool_result", fromStatus: "running", toStatus: "failed", idempotencyKey: `qa-ev5-${runId}`, payload: { transitionVersion: 5 } },
    { companyId, missionId, workflowRunId: runId, workflowStepRunId: stepRunIds.qa, eventType: "workflow_step_status_transition", layer: "workflow_sync", fromStatus: "pending", toStatus: "skipped", idempotencyKey: `wf-step-status:${stepRunIds.qa}:skipped:7`, payload: { priorStatus: "pending", transitionVersion: 7 } },
  ]);
  if (opts?.includeIfBranch) {
    await db.insert(workflowTransitionEvents).values([
      { companyId, missionId, workflowRunId: runId, workflowStepRunId: stepRunIds.branchTrue, eventType: "workflow_step_status_transition", layer: "workflow_tool_result", fromStatus: "running", toStatus: "failed", idempotencyKey: `bt-ev1-${runId}`, payload: { transitionVersion: 1 } },
      { companyId, missionId, workflowRunId: runId, workflowStepRunId: stepRunIds.branchTrue, eventType: "workflow_step_status_transition", layer: "workflow_sync", fromStatus: "pending", toStatus: "skipped", idempotencyKey: `wf-step-status:${stepRunIds.branchTrue}:skipped:3`, payload: { priorStatus: "pending", transitionVersion: 3 } },
    ]);
  }
  return { companyId, agentId, missionId, workflowId, runId, steps, stepRunIds };
}

describe("P0-64 stale runnable skipped sibling consumer reopen", () => {
  let owned: Awaited<ReturnType<typeof createCascadeHarness>>;
  beforeAll(async () => { owned = await createCascadeHarness(); }, 60000);
  afterAll(async () => { setCanary(null); setWorkflowToolStepExecutor(null); await owned?.close(); }, 60000);
  beforeEach(async () => { setCanary(null); setWorkflowToolStepExecutor(null); await owned.db.delete(instanceSettings); });
  afterEach(() => { setCanary(null); setWorkflowToolStepExecutor(null); });

  it("T1: switch 81a3e8c3 post-09:07:53Z /resume reopens qa->publish->verify, preserves validate skip, dispatches qa, idempotent", async () => {
    const w = await seedOnboardingFork(owned.db, { runStatus: "failed" });
    setCanary(w.missionId);
    const executed: string[] = [];
    setWorkflowToolStepExecutor(async (req) => { executed.push(req.stepId); return { accepted: true }; });
    const res1 = await request(makeApp(owned.db, w.companyId)).post(`/api/workflow-runs/${w.runId}/resume`).send({});
    expect(res1.status).toBe(200);
    const by1 = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    expect(by1.build).toMatchObject({ status: "completed", retryCount: 0, executionGeneration: 0 });
    expect(by1.prescreen).toMatchObject({ status: "completed", retryCount: 0, executionGeneration: 0 });
    expect(by1.validate).toMatchObject({ status: "skipped", executionGeneration: 0 });
    expect(by1.validate.metadata).toMatchObject({ controlFlowSkipped: true });
    expect(by1.qa).toMatchObject({ status: "running", retryCount: 0, executionGeneration: 1 });
    expect(by1.qa.metadata?.toolQueue?.status).toBe("queued");
    expect(by1.qa.metadata).not.toMatchObject({ controlFlowSkipped: true });
    for (const id of ["publish", "verify"]) {
      expect(by1[id]).toMatchObject({ status: "pending", retryCount: 0, executionGeneration: 1 });
      expect(by1[id].metadata).not.toMatchObject({ controlFlowSkipped: true });
    }
    await processQueuedWorkflowToolStepRuns(owned.db);
    expect(executed).toEqual(["qa"]);
    const eventsBefore = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    const res2 = await request(makeApp(owned.db, w.companyId)).post(`/api/workflow-runs/${w.runId}/resume`).send({});
    expect(res2.status).toBe(200);
    const eventsAfter = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    expect(eventsAfter.filter((e: any) => e.eventType === "workflow_checkpoint_continue").length)
      .toBe(eventsBefore.filter((e: any) => e.eventType === "workflow_checkpoint_continue").length);
  }, 30000);

  it("T2: switch 81a3e8c3 pre-09:07:48Z auto-sync reopens BOTH prescreen & qa->publish->verify and converges to completed", async () => {
    const w = await seedOnboardingFork(owned.db, { prescreenAt: T1 });
    setCanary(w.missionId);
    const executed: Array<{ stepId: string; stepRunId: string; requestId: string; toolName: string }> = [];
    setWorkflowToolStepExecutor(async (req) => {
      executed.push({ stepId: req.stepId, stepRunId: req.stepRunId, requestId: req.requestId, toolName: req.toolName });
      return { accepted: true };
    });
    const res1 = await syncWorkflowRunState(owned.db, w.runId);
    expect(res1.status).toBe("running");
    const by1 = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    expect(by1.prescreen).toMatchObject({ status: "running", retryCount: 1, executionGeneration: 1 });
    expect(by1.qa).toMatchObject({ status: "running", retryCount: 0, executionGeneration: 1 });
    expect(by1.publish).toMatchObject({ status: "pending", retryCount: 0, executionGeneration: 1 });
    expect(by1.verify).toMatchObject({ status: "pending", retryCount: 0, executionGeneration: 1 });
    expect(by1.validate).toMatchObject({ status: "skipped", executionGeneration: 0 });
    for (let i = 0; i < 4; i++) {
      await processQueuedWorkflowToolStepRuns(owned.db);
      while (executed.length > 0) {
        const next = executed.shift()!;
        await completeWorkflowToolStepFromResult(owned.db, { ...next, companyId: w.companyId, workflowRunId: w.runId, success: true, stdout: "{}" });
      }
    }
    const finalRun = await syncWorkflowRunState(owned.db, w.runId);
    expect(finalRun.status).toBe("completed");
    const byFinal = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    for (const id of ["build", "prescreen", "qa", "publish", "verify"]) expect(byFinal[id].status).toBe("completed");
    expect(byFinal.validate).toMatchObject({ status: "skipped", executionGeneration: 0 });
  }, 30000);

  it("T3: false-branch non-flap: validate & branchFalse stay skipped (0 gen bump) while prior-executed branchTrue reopens & launches", async () => {
    const w = await seedOnboardingFork(owned.db, { includeIfBranch: true, ifAt: T3, qaStatus: "completed", qaAt: T3, publishStatus: "completed", publishAt: T3, verifyStatus: "completed", verifyAt: T3 });
    setCanary(w.missionId);
    const executed: string[] = [];
    setWorkflowToolStepExecutor(async (req) => { executed.push(req.stepId); return { accepted: true }; });
    await syncWorkflowRunState(owned.db, w.runId);
    const by1 = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    expect(by1.validate).toMatchObject({ status: "skipped", executionGeneration: 0 });
    expect(by1.branchFalse).toMatchObject({ status: "skipped", executionGeneration: 0 });
    expect(by1.branchTrue).toMatchObject({ status: "running", retryCount: 0, executionGeneration: 1 });
    await processQueuedWorkflowToolStepRuns(owned.db);
    expect(executed).toEqual(["branchTrue"]);
  }, 30000);

  it("T4: monotonicity: qa re-skipped at T3 > build.completedAt(T2) is never re-cleared (zero infinite loop)", async () => {
    const w = await seedOnboardingFork(owned.db, { prescreenStatus: "running", prescreenAt: null, qaAt: T3 });
    setCanary(w.missionId);
    expect(hasAnyStaleSkippedCandidate(w.steps as any, await stepRows(owned.db, w.runId))).toBe(false);
    await syncWorkflowRunState(owned.db, w.runId);
    const qaRow = (await stepRows(owned.db, w.runId)).find((r: any) => r.stepId === "qa");
    expect(qaRow).toMatchObject({ status: "skipped", executionGeneration: 0 });
  }, 30000);

  it("T5: v1 heartbeat drain fence defers qa skip-clear until build.dispatchReadyAt is stamped, then emits audit event", async () => {
    await owned.db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: true } });
    const w = await seedOnboardingFork(owned.db, { prescreenStatus: "running", prescreenAt: null, buildDispatchReadyAt: null, buildIssueLess: true });
    setCanary(w.missionId);
    setWorkflowToolStepExecutor(async () => ({ accepted: true }));
    await syncWorkflowRunState(owned.db, w.runId);
    const by1 = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    for (const id of ["qa", "publish", "verify"]) expect(by1[id]).toMatchObject({ status: "skipped", executionGeneration: 0 });
    const events1 = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    expect(events1.some((e: any) => e.eventType === "workflow_checkpoint_stale_skip_cleared")).toBe(false);

    await owned.db.update(workflowStepRuns).set({ dispatchReadyAt: T2 }).where(eq(workflowStepRuns.id, w.stepRunIds.build!));
    await syncWorkflowRunState(owned.db, w.runId);
    const by2 = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    expect(by2.qa).toMatchObject({ status: "running", executionGeneration: 1 });
    expect(by2.publish).toMatchObject({ status: "pending", executionGeneration: 1 });
    expect(by2.verify).toMatchObject({ status: "pending", executionGeneration: 1 });
    const events2 = await owned.db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    expect(events2.some((e: any) => e.eventType === "workflow_checkpoint_stale_skip_cleared")).toBe(true);
  }, 30000);

  it("T6: enforces published stopAt protection, CHECKPOINT_MAX_STEP_ATTEMPTS cap, and P0-33/P0-46 mission fences", async () => {
    const wPub = await seedOnboardingFork(owned.db, { publishStatus: "completed", publishAt: T1, publicationContract: true });
    setCanary(wPub.missionId);
    setWorkflowToolStepExecutor(async () => ({ accepted: true }));
    await owned.db.insert(effectIntents).values({
      companyId: wPub.companyId, effectKind: CMS_PUBLISH_EFFECT_KIND, effectId: `eff-${randomUUID()}`,
      anchorKey: "post-1", generationKey: "gen-1", paramsHash: "hash-1", status: "applied", attemptRunId: "pub-attempt-1",
    });
    await syncWorkflowRunState(owned.db, wPub.runId);
    const byPub = Object.fromEntries((await stepRows(owned.db, wPub.runId)).map((r: any) => [r.stepId, r]));
    expect(byPub.qa).toMatchObject({ status: "running", executionGeneration: 1 });
    expect(byPub.publish).toMatchObject({ status: "completed", executionGeneration: 0 });
    expect(byPub.verify).toMatchObject({ status: "skipped", executionGeneration: 0 });

    const wCap = await seedOnboardingFork(owned.db, { qaRetryCount: CHECKPOINT_MAX_STEP_ATTEMPTS });
    setCanary(wCap.missionId);
    const inv = await invalidateStaleCheckpointConsumers(owned.db, {
      run: (await owned.db.select().from(workflowRuns).where(eq(workflowRuns.id, wCap.runId)))[0]!,
      steps: wCap.steps as any, stepRuns: await stepRows(owned.db, wCap.runId),
    });
    expect(inv.reopenedStepRunIds).toEqual([]);
    expect(inv.clearedSkippedStepRunIds).toEqual([]);
    expect(inv.cappedStepRunIds).toEqual([wCap.stepRunIds.qa]);

    const wTerm = await seedOnboardingFork(owned.db, { runStatus: "failed", missionStatus: "completed" });
    setCanary(wTerm.missionId);
    const rTerm = await request(makeApp(owned.db, wTerm.companyId)).post(`/api/workflow-runs/${wTerm.runId}/resume`).send({});
    expect(rTerm.status).toBe(409);
    expect(rTerm.body.error).toContain("checkpoint_mission_terminal_reopen_rejected");

    const wSup = await seedOnboardingFork(owned.db, { runStatus: "failed", missionStatus: "active" });
    setCanary(wSup.missionId);
    await owned.db.insert(workflowRuns).values({
      id: randomUUID(), workflowId: wSup.workflowId, companyId: wSup.companyId, missionId: wSup.missionId,
      status: "completed", triggeredBy: "test", createdAt: T3, startedAt: T3, completedAt: T3,
    });
    await expect(continueCheckpointRun(owned.db, { runId: wSup.runId, companyId: wSup.companyId, steps: wSup.steps as any }))
      .rejects.toThrow("checkpoint_mission_completed_run_fence_rejected");
  }, 30000);

  it("T7: default-OFF checkpoint flag preserves P0-18 fail-closed legacy contract for multi-event qa", async () => {
    const w = await seedOnboardingFork(owned.db, { prescreenStatus: "running", prescreenAt: null });
    setCanary(null);
    await syncWorkflowRunState(owned.db, w.runId);
    const by = Object.fromEntries((await stepRows(owned.db, w.runId)).map((r: any) => [r.stepId, r]));
    expect(by.qa).toMatchObject({ status: "skipped", executionGeneration: 0 });
    expect(by.publish).toMatchObject({ status: "skipped", executionGeneration: 0 });
  }, 30000);
});
