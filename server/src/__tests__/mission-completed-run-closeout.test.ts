import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, missionPlanArtifacts, missionPlanDecisionSubmissions, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { missionRoutes } from "../routes/missions.js";
import { createMissionWorkSettlement } from "../services/missions/mission-work-settlement.js";
import { OWNER_HUMAN_LAYER } from "../services/missions/owner-human-request-contract.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping completed-run closeout tests: ${support.reason ?? "unsupported"}`);

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("mission-completed-closeout-");
  db = createDb(temp.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

const at = (day: number, hour = 0) => new Date(Date.UTC(2026, 0, day, hour));
type Base = Awaited<ReturnType<typeof seedMission>>;
type PlanInput = { status?: string; createdAt?: Date; checkoutRunId?: string; executionRunId?: string; executionLockedAt?: Date };

function boardApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = { type: "board", source: "local_implicit", userId: "board-user" } as typeof req.actor;
    next();
  });
  app.use("/api", missionRoutes(db));
  app.use(errorHandler);
  return app;
}

async function seedMission() {
  const companyId = randomUUID(), ownerAgentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "CloseoutCo", issuePrefix: `C${companyId.slice(0, 5)}` });
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", status: "active" });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Closeout mission", status: "active", description: "Created automatically for workflow run: closeout regression", startedAt: at(1) });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "wf", stepsJson: [] });
  await db.insert(missionPlanArtifacts).values({ companyId, missionId, ownerAgentId, missionGoal: "goal" });
  return { companyId, ownerAgentId, missionId, workflowId };
}

async function addRun(base: Base, input: { status: string; createdAt: Date; completedAt?: Date; stepStatus?: string; workflowId?: string }) {
  const runId = randomUUID(), stepRunId = randomUUID();
  await db.insert(workflowRuns).values({ id: runId, workflowId: input.workflowId ?? base.workflowId, companyId: base.companyId, missionId: base.missionId,
    status: input.status, triggeredBy: "test", createdAt: input.createdAt, startedAt: input.createdAt, completedAt: input.completedAt ?? null });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: "step", status: input.stepStatus ?? (input.status === "completed" ? "completed" : "failed"),
    startedAt: input.createdAt, completedAt: input.completedAt ?? input.createdAt });
  return { runId, stepRunId };
}

async function addIssue(base: Base, input: { title: string; status: string; originKind: string; originId?: string | null; originRunId?: string | null;
  createdAt?: Date; checkoutRunId?: string; executionRunId?: string; executionLockedAt?: Date }) {
  const id = randomUUID();
  await db.insert(issues).values({ id, companyId: base.companyId, missionId: base.missionId, title: input.title, status: input.status,
    originKind: input.originKind, originId: input.originId ?? null, originRunId: input.originRunId ?? null, assigneeAgentId: base.ownerAgentId,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}), ...(input.checkoutRunId ? { checkoutRunId: input.checkoutRunId } : {}),
    ...(input.executionRunId ? { executionRunId: input.executionRunId } : {}), ...(input.executionLockedAt ? { executionLockedAt: input.executionLockedAt } : {}) });
  return id;
}

async function proofSeed() {
  const base = await seedMission();
  const failed = await addRun(base, { status: "failed", createdAt: at(1) });
  const completed = await addRun(base, { status: "completed", createdAt: at(3), completedAt: at(4), stepStatus: "completed" });
  return { ...base, failed, completed };
}
const openWork = (base: Base) => createMissionWorkSettlement(db)(base.companyId, base.missionId);
const hideIssue = async (id: string) => { await db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, id)); };
const missionRow = (missionId: string) => db.select().from(missions).where(eq(missions.id, missionId)).then((rows) => rows[0]!);
const patchCompleted = (base: Base) => request(boardApp()).patch(`/api/missions/${base.missionId}`).send({ status: "completed" });

async function hasReopenActivity(base: Base) {
  const rows = await db.select({ action: activityLog.action }).from(activityLog).where(and(eq(activityLog.entityType, "mission"), eq(activityLog.entityId, base.missionId)));
  return rows.some((row) => row.action === "mission.reopened_for_unsettled_work");
}

async function expectPatchBlocked(base: Base) {
  const res = await patchCompleted(base);
  expect(res.status).toBe(409);
  expect((await missionRow(base.missionId)).status).toBe("active");
}

async function seedA1Residue(base: Awaited<ReturnType<typeof proofSeed>>) {
  const sourceIssueId = await addIssue(base, { title: "Failed execution source", status: "blocked", originKind: "workflow_execution", originId: base.failed.runId, originRunId: base.failed.runId });
  const unblockIssueId = await addIssue(base, { title: "[Unblock] failed source", status: "blocked", originKind: "mission_main_executor_unblock", originId: sourceIssueId });
  return { sourceIssueId, unblockIssueId };
}

async function addPlan(base: Base, input: PlanInput = {}) {
  return addIssue(base, { title: "Stale executor plan", status: input.status ?? "todo", originKind: "mission_main_executor_plan", createdAt: input.createdAt ?? at(2),
    checkoutRunId: input.checkoutRunId, executionRunId: input.executionRunId, executionLockedAt: input.executionLockedAt });
}

async function addHeartbeat(base: Base) {
  const id = randomUUID();
  await db.insert(heartbeatRuns).values({ id, companyId: base.companyId, agentId: base.ownerAgentId, status: "succeeded", finishedAt: new Date() });
  return id;
}

async function setArtifactRefs(base: Base, refs: Record<string, unknown>) {
  await db.update(missionPlanArtifacts).set({ refs }).where(and(eq(missionPlanArtifacts.companyId, base.companyId), eq(missionPlanArtifacts.missionId, base.missionId)));
}

async function addToolUnblock(base: Awaited<ReturnType<typeof proofSeed>>, correct: boolean, extraMalformed = false) {
  const sourceIssueId = await addIssue(base, { title: "Owner oversight source", status: "in_progress", originKind: "mission_main_executor_oversight" });
  const unblockIssueId = await addIssue(base, { title: "[Owner Action] tool step", status: "todo",
    originKind: "mission_main_executor_unblock", originId: sourceIssueId });
  const payload = { schemaVersion: 2 as const, kind: "tool_step" as const, companyId: base.companyId, missionId: base.missionId,
    anchorIssueId: unblockIssueId, sourceIssueId, workflowRunId: correct ? base.failed.runId : randomUUID(), stepRunId: base.failed.stepRunId };
  await db.insert(workflowTransitionEvents).values({ companyId: base.companyId, missionId: base.missionId, issueId: unblockIssueId,
    workflowRunId: base.failed.runId, workflowStepRunId: base.failed.stepRunId, layer: OWNER_HUMAN_LAYER,
    eventType: "owner_tool_recovery_target_v1", idempotencyKey: `owner-tool-card:v2:${base.failed.stepRunId}:${unblockIssueId}`, payload });
  if (extraMalformed) await db.insert(workflowTransitionEvents).values({ companyId: base.companyId, missionId: base.missionId,
    issueId: unblockIssueId, workflowRunId: base.failed.runId, workflowStepRunId: base.failed.stepRunId, layer: OWNER_HUMAN_LAYER,
    eventType: "owner_tool_recovery_target_v1", idempotencyKey: `owner-tool-card:malformed:${base.failed.stepRunId}`, payload: { kind: "tool_step" } });
  return { sourceIssueId, unblockIssueId };
}

async function addRawToolLink(base: Awaited<ReturnType<typeof proofSeed>>, input: {
  schemaVersion: 1 | 2; stepRunId: unknown; rowStepRunId: string | null; sourceIssueId?: unknown;
}) {
  const workflowRunId = base.failed.runId;
  const unblockIssueId = await addIssue(base, { title: "[Owner Action] raw tool step", status: "in_progress",
    originKind: "mission_main_executor_unblock", originId: typeof input.sourceIssueId === "string" ? input.sourceIssueId : null });
  const shared = { kind: "tool_step" as const, workflowRunId, stepRunId: input.stepRunId };
  const payload = input.schemaVersion === 1 ? { schemaVersion: 1 as const, ...shared } : { schemaVersion: 2 as const, ...shared,
    companyId: base.companyId, missionId: base.missionId, anchorIssueId: unblockIssueId, sourceIssueId: input.sourceIssueId };
  await db.insert(workflowTransitionEvents).values({ companyId: base.companyId, missionId: base.missionId, issueId: unblockIssueId,
    workflowRunId, workflowStepRunId: input.rowStepRunId, layer: OWNER_HUMAN_LAYER, eventType: "owner_tool_recovery_target_v1",
    idempotencyKey: input.schemaVersion === 1 ? `owner-tool-card:${String(input.stepRunId)}` : `owner-tool-card:v2:${String(input.stepRunId)}:${unblockIssueId}`,
    payload });
  return unblockIssueId;
}

describeEP("mission completed-run closeout", () => {
  it("A1 regression: PATCH completed ignores superseded failed-run execution and unblock residue", async () => {
    const base = await proofSeed();
    await seedA1Residue(base);
    const res = await patchCompleted(base);
    expect(res.status).toBe(200);
    expect((await missionRow(base.missionId)).status).toBe("completed");
    expect(await hasReopenActivity(base)).toBe(false);
  });
  it("RES-13437 regression: idle stale executor-plan residue from a superseded failed run permits completed closeout", async () => {
    const base = await proofSeed();
    await addPlan(base);
    const res = await patchCompleted(base);
    expect(res.status).toBe(200);
    expect((await missionRow(base.missionId)).status).toBe("completed");
    expect(await hasReopenActivity(base)).toBe(false);
  });
  it("idle stale executor plan without an older failed run still blocks closeout", async () => {
    const base = await seedMission();
    await addRun(base, { status: "completed", createdAt: at(3), completedAt: at(4), stepStatus: "completed" });
    await addPlan(base);
    await expectPatchBlocked(base);
  });
  it("executor plan created after completed-run proof still blocks closeout", async () => {
    const base = await proofSeed();
    await addPlan(base, { createdAt: at(5) });
    await expectPatchBlocked(base);
  });
  it("in-progress, checked-out, execution-bound, and execution-locked stale plans still block closeout", async () => {
    for (const mode of ["in_progress", "checkout", "execution", "executionLocked"] as const) {
      const base = await proofSeed();
      const input: PlanInput = mode === "in_progress" ? { status: "in_progress" } : {};
      if (mode === "checkout") input.checkoutRunId = await addHeartbeat(base);
      if (mode === "execution") input.executionRunId = await addHeartbeat(base);
      if (mode === "executionLocked") input.executionLockedAt = at(2, 1);
      await addPlan(base, input);
      await expectPatchBlocked(base);
    }
  });
  it("structured submission or owner-plan artifact lineage keeps stale plan closeout in the P0-20 authority path", async () => {
    for (const mode of ["submission", "artifact"] as const) {
      const base = await proofSeed();
      const planIssueId = await addPlan(base);
      if (mode === "submission") await db.insert(missionPlanDecisionSubmissions).values({ companyId: base.companyId,
        missionId: base.missionId, planningIssueId: planIssueId, decisionHash: "stale-decision", decision: {}, status: "rejected" });
      else await setArtifactRefs(base, { ownerPlanDecision: { planningIssueId: planIssueId } });
      await expectPatchBlocked(base);
    }
  });
  it("latest artifact revision blocks, board-start waits, and pending or unverified planQA fail closed", async () => {
    for (const refs of [{ revisionBlockedUnits: [{ unit: "blocked" }] }, { paqoWorkflow: { awaitingBoardStart: true } },
      { planQa: { issueId: randomUUID(), status: "pending", decisionHash: "qa" } },
      { planQa: { issueId: randomUUID(), status: "pass", verdict: "pass", decisionHash: "qa" } }]) {
      const base = await proofSeed();
      await setArtifactRefs(base, refs);
      await addPlan(base);
      await expectPatchBlocked(base);
    }
  });
  it("open workflow_execution work linked to the latest completed run still blocks with the existing 409 path", async () => {
    const base = await proofSeed();
    const latestIssueId = await addIssue(base, { title: "Latest run work", status: "todo", originKind: "workflow_execution",
      originId: base.completed.runId, originRunId: base.completed.runId });
    expect(await openWork(base)).toEqual({ id: latestIssueId, status: "todo" });
    const res = await patchCompleted(base);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("was not applied");
    expect((await missionRow(base.missionId)).status).toBe("active");
    expect(await hasReopenActivity(base)).toBe(true);
  });
  it("open manual mission work still blocks when failed-run residue is ignored", async () => {
    const base = await proofSeed();
    await seedA1Residue(base);
    const manualIssueId = await addIssue(base, { title: "Manual follow-up", status: "todo", originKind: "manual" });
    expect(await openWork(base)).toEqual({ id: manualIssueId, status: "todo" });
  });
  it("newer failed, pending, or running runs after a completed run disable superseded filtering", async () => {
    for (const status of ["failed", "pending", "running"] as const) {
      const base = await seedMission();
      const oldFailed = await addRun(base, { status: "failed", createdAt: at(1) });
      await addRun(base, { status: "completed", createdAt: at(2), completedAt: at(2, 1), stepStatus: "completed" });
      await addRun(base, { status, createdAt: at(3) });
      const residueId = await addIssue(base, { title: `Residue ${status}`, status: "blocked", originKind: "workflow_execution",
        originId: oldFailed.runId, originRunId: oldFailed.runId });
      expect(await openWork(base)).toEqual({ id: residueId, status: "blocked" });
    }
  });
  it("source-linked unblock and exactly linked tool recovery residue are ignored", async () => {
    const base = await proofSeed();
    await seedA1Residue(base);
    await addToolUnblock(base, true);
    expect(await openWork(base)).toBeNull();
  });
  it("exactly linked v1 tool recovery residue is ignored", async () => {
    const base = await proofSeed();
    const sourceIssueId = await addIssue(base, { title: "V1 oversight source", status: "in_progress", originKind: "mission_main_executor_oversight" });
    await addRawToolLink(base, { schemaVersion: 1, stepRunId: base.failed.stepRunId, rowStepRunId: base.failed.stepRunId, sourceIssueId });
    expect(await openWork(base)).toBeNull();
  });
  it("v1 null or missing source anchors and absent steps remain blocking", async () => {
    for (const mode of ["null-source", "missing-source", "missing-step"] as const) {
      const base = await proofSeed();
      const oversightSourceId = await addIssue(base, { title: "V1 oversight source", status: "in_progress", originKind: "mission_main_executor_oversight" });
      const stepRunId = mode === "missing-step" ? randomUUID() : base.failed.stepRunId;
      const sourceIssueId = mode === "null-source" ? null : mode === "missing-source" ? randomUUID() : oversightSourceId;
      const unblockIssueId = await addRawToolLink(base, { schemaVersion: 1, sourceIssueId, stepRunId, rowStepRunId: stepRunId });
      expect(await openWork(base)).toEqual({ id: unblockIssueId, status: "in_progress" });
    }
  });
  it("null, non-UUID, and unverifiable v1 tool identities remain blocking", async () => {
    for (const stepRunId of [null, "not-a-uuid"] as const) {
      const base = await proofSeed();
      const unblockIssueId = await addRawToolLink(base, { schemaVersion: 1, stepRunId, rowStepRunId: null });
      expect(await openWork(base)).toEqual({ id: unblockIssueId, status: "in_progress" });
    }
    const pairBase = await proofSeed();
    const pairIssueId = await addRawToolLink(pairBase, { schemaVersion: 1,
      stepRunId: pairBase.completed.stepRunId, rowStepRunId: pairBase.completed.stepRunId });
    expect(await openWork(pairBase)).toEqual({ id: pairIssueId, status: "in_progress" });
  });
  it("null, non-UUID, missing, or wrong-source v2 identities remain blocking", async () => {
    for (const sourceIssueId of [null, "not-a-uuid", randomUUID()] as const) {
      const base = await proofSeed();
      const unblockIssueId = await addRawToolLink(base, { schemaVersion: 2, sourceIssueId,
        stepRunId: base.failed.stepRunId, rowStepRunId: base.failed.stepRunId });
      expect(await openWork(base)).toEqual({ id: unblockIssueId, status: "in_progress" });
    }
    for (const originKind of ["manual", "workflow_execution"] as const) {
      const base = await proofSeed(), wrongRun = originKind === "workflow_execution";
      const sourceIssueId = await addIssue(base, { title: "Wrong source", status: "blocked", originKind,
        originId: wrongRun ? base.completed.runId : null, originRunId: wrongRun ? base.completed.runId : null });
      await hideIssue(sourceIssueId);
      const unblockIssueId = await addRawToolLink(base, { schemaVersion: 2, sourceIssueId,
        stepRunId: base.failed.stepRunId, rowStepRunId: base.failed.stepRunId });
      expect(await openWork(base)).toEqual({ id: unblockIssueId, status: "in_progress" });
    }
  });
  it("malformed or ambiguous tool linkage and missing workflow runs preserve blocking behavior", async () => {
    const malformedBase = await proofSeed(), malformed = await addToolUnblock(malformedBase, false);
    expect(await openWork(malformedBase)).toEqual({ id: malformed.unblockIssueId, status: "todo" });
    const ambiguousBase = await proofSeed(), ambiguous = await addToolUnblock(ambiguousBase, true, true);
    expect(await openWork(ambiguousBase)).toEqual({ id: ambiguous.unblockIssueId, status: "todo" });
    const noRunBase = await seedMission();
    const noRunIssueId = await addIssue(noRunBase, { title: "No-run execution work", status: "blocked",
      originKind: "workflow_execution", originId: randomUUID(), originRunId: randomUUID() });
    expect(await openWork(noRunBase)).toEqual({ id: noRunIssueId, status: "blocked" });
  });
  it("latest-run timestamp tie fails closed", async () => {
    const base = await seedMission(), tiedAt = at(2);
    const failed = await addRun(base, { status: "failed", createdAt: tiedAt });
    await addRun(base, { status: "completed", createdAt: tiedAt, completedAt: at(3), stepStatus: "completed" });
    const residueId = await addIssue(base, { title: "Tied residue", status: "blocked", originKind: "workflow_execution",
      originId: failed.runId, originRunId: failed.runId });
    expect(await openWork(base)).toEqual({ id: residueId, status: "blocked" });
  });
});
