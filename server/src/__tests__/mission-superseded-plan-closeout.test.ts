import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issueComments, issues,
  missionPlanArtifacts, missionPlanDecisionSubmissions, missionPlanQaVerdicts, missions,
  operatorDecisions, schedules, workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { settleMissionWithSupersededExecutorPlans } from "../services/missions/superseded-plan-closeout.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping superseded-plan closeout tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("mission-superseded-plan-closeout-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

const OLD = new Date("2026-01-01T00:00:00.000Z");
const OLDER = new Date("2025-12-31T23:00:00.000Z");
type Db = ReturnType<typeof createDb>;
type Seed = Awaited<ReturnType<typeof seedCloseoutMission>>;

async function seedCloseoutMission(workflowCreated = false) {
  const db = createDb(tempDb!.connectionString);
  const companyId = randomUUID(); const missionId = randomUUID(); const ownerAgentId = randomUUID();
  const workflowId = randomUUID(); const runId = randomUUID(); const stepRunId = randomUUID();
  const candidateIssueId = randomUUID(); const replacementIssueId = randomUUID(); const oversightIssueId = randomUUID();
  const qaIssueId = randomUUID(); const supersededArtifactId = randomUUID(); const activeArtifactId = randomUUID();
  const oldHash = `old-${randomUUID()}`; const newHash = `new-${randomUUID()}`;
  await db.insert(companies).values({ id: companyId, name: "Closeout Co", issuePrefix: `C${companyId.slice(0, 5)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Closeout mission",
    description: workflowCreated ? `Created automatically for workflow run: ${runId}` : "ordinary mission",
    status: "active", startedAt: OLDER, createdAt: OLDER, updatedAt: OLDER });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "paqo", stepsJson: [], createdAt: OLDER, updatedAt: OLDER });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId, missionId, status: "completed", triggeredBy: "test", createdAt: OLDER, startedAt: OLDER, completedAt: OLD });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: "step-1", status: "completed", startedAt: OLDER, completedAt: OLD });
  const issueRows = [
    { id: candidateIssueId, title: "[PLAN] old", status: "todo", completedAt: null, originKind: "mission_main_executor_plan" },
    { id: replacementIssueId, title: "[PLAN] replacement", status: "done", completedAt: OLD, originKind: "mission_main_executor_plan" },
    { id: oversightIssueId, title: "oversight", status: "todo", completedAt: null, originKind: "mission_main_executor_oversight" },
    { id: qaIssueId, title: "[PLAN-QA] replacement", status: "done", completedAt: OLD, originKind: "mission_plan_qa" },
  ] as const;
  for (const row of issueRows) await db.insert(issues).values({ id: row.id, companyId, missionId, title: row.title,
    status: row.status, originKind: row.originKind, assigneeAgentId: ownerAgentId, createdAt: OLDER, updatedAt: OLDER, completedAt: row.completedAt });
  const ownerRef = (planningIssueId: string, decisionHash: string) => ({ planningIssueId, commentId: null, decisionHash });
  await db.insert(missionPlanArtifacts).values([
    { id: supersededArtifactId, companyId, missionId, revision: 1, status: "superseded", ownerAgentId, missionGoal: "goal", refs: { ownerPlanDecision: ownerRef(candidateIssueId, oldHash) }, createdAt: OLDER, updatedAt: OLDER },
    { id: activeArtifactId, companyId, missionId, revision: 2, status: "active", ownerAgentId, missionGoal: "goal", refs: {
      ownerPlanDecision: ownerRef(replacementIssueId, newHash), paqoWorkflow: { decisionHash: newHash, workflowRunId: runId },
      planQa: { issueId: qaIssueId, decisionHash: newHash, status: "pass", verdict: "pass" } }, createdAt: OLDER, updatedAt: OLDER },
  ]);
  await db.insert(missionPlanQaVerdicts).values({ companyId, missionId, missionPlanArtifactId: activeArtifactId, planQaIssueId: qaIssueId,
    decisionHash: newHash, verdict: "pass", sourceCommentId: null, createdAt: OLDER, updatedAt: OLDER });
  for (const [planningIssueId, decisionHash] of [[candidateIssueId, oldHash], [replacementIssueId, newHash]] as const) {
    await db.insert(missionPlanDecisionSubmissions).values({ companyId, missionId, planningIssueId, decisionHash, decision: {}, status: "recorded",
      sourceCommentId: null, createdAt: OLDER, updatedAt: OLDER });
  }
  return { db, companyId, missionId, ownerAgentId, workflowId, runId, stepRunId, candidateIssueId, replacementIssueId,
    oversightIssueId, qaIssueId, activeArtifactId, oldHash, newHash };
}

async function reconcile(seed: Seed) {
  const mission = await seed.db.select().from(missions).where(eq(missions.id, seed.missionId)).then((rows) => rows[0]);
  return createOwnerActions({ db: seed.db, deps: {} }).reconcileMissionStatusFromWorkflowRuns(mission);
}
async function state(seed: Seed) {
  const [mission] = await seed.db.select().from(missions).where(eq(missions.id, seed.missionId));
  const issueRows = await seed.db.select().from(issues).where(eq(issues.missionId, seed.missionId));
  const comments = await seed.db.select().from(issueComments).where(eq(issueComments.companyId, seed.companyId));
  const activity = await seed.db.select().from(activityLog).where(and(eq(activityLog.companyId, seed.companyId), eq(activityLog.action, "mission.superseded_executor_plan_closed")));
  return { mission, issueRows, comments, activity };
}
async function expectNoCloseout(seed: Seed) {
  await reconcile(seed);
  const after = await state(seed);
  expect(after.mission.status).toBe("active");
  expect(after.issueRows.find((row) => row.id === seed.candidateIssueId)?.status).toBe("todo");
  expect(after.comments).toHaveLength(0);
  expect(after.activity).toHaveLength(0);
}
async function expectOnlyAuditCommentAndMissionActive(seed: Seed, expectedComments = 1) {
  await reconcile(seed); const after = await state(seed);
  expect(after.mission.status).toBe("active");
  expect(after.issueRows.find((row) => row.id === seed.candidateIssueId)?.status).toBe("todo");
  expect(after.comments).toHaveLength(expectedComments); expect(after.activity).toHaveLength(0);
}

const definition = {
  options: [], selection: null,
  actions: [{ id: "approve", label: "Approve", outcome: "approve" as const, tone: "primary" as const, requiresSelection: false }],
  comment: { mode: "disabled" as const, label: null, placeholder: null, maxLength: 0 }, approvedScope: [], forbiddenScope: [],
  humanReview: { schemaVersion: "human-review-v1" as const, decisionSubject: "Race decision",
    evidence: [{ label: "Mission", href: "/missions/x", location: "Mission detail" }], interpretation: "A human decision is requested.",
    impact: { ifApproved: "Approved.", ifRejected: "Rejected.", ifWrong: "Wrong work may continue." }, unresolvedFacts: [],
    questions: ["Approve?"], recommendedNextStep: "Review and decide.", requiredReviewer: "Human Operator" },
};
function cardInput(missionId: string, requestKey = `race-${randomUUID()}`) {
  return { schemaVersion: 1 as const, requestKey, priority: "medium" as const, interactionType: "action" as const,
    title: "Race card", description: "Competing card", sourceType: "test", sourceId: requestKey,
    sourceContext: { missionId, workflowId: null, workflowRunId: null, artifactRefs: [] }, definition, issueId: null, continuationMode: "none" as const };
}
function writeCard(db: Db, companyId: string, missionId: string, agentId: string, key?: string) {
  return operatorDecisionWriteService(db).create(companyId, cardInput(missionId, key), { type: "agent", id: agentId });
}
function agentWakeupValues(seed: Seed, at: Date, overrides: Record<string, unknown> = {}) {
  return { companyId: seed.companyId, agentId: seed.ownerAgentId, source: "test", reason: "closeout-test", payload: {},
    requestedAt: at, createdAt: at, updatedAt: at, ...overrides };
}
async function installSleepTrigger(db: Db, table: "issues" | "operator_decisions", key: string, seconds: number) {
  const fn = table === "issues" ? "p020_sleep_plan_close" : "p020_sleep_card_insert";
  const pred = table === "issues" ? `NEW.id = '${key}'::uuid and NEW.status = 'done'` : `NEW.request_key = '${key}'`;
  await db.$client.unsafe(`create or replace function ${fn}() returns trigger language plpgsql as $$
    begin if ${pred} then perform pg_sleep(${seconds}); end if; return NEW; end $$;
    drop trigger if exists ${fn} on ${table}; create trigger ${fn} before ${table === "issues" ? "update" : "insert"} on ${table} for each row execute function ${fn}();`);
  return async () => db.$client.unsafe(`drop trigger if exists ${fn} on ${table}; drop function if exists ${fn}()`);
}

describeDb("mission superseded executor-plan closeout", () => {
  it.each([false, true])("closes only a proved superseded plan and settles mission (workflow-created=%s)", async (workflowCreated) => {
    const seed = await seedCloseoutMission(workflowCreated);
    const result = await reconcile(seed);
    expect(result.status).toBe("completed");
    const after = await state(seed);
    expect(after.mission.status).toBe("completed");
    expect(after.issueRows.find((row) => row.id === seed.candidateIssueId)?.status).toBe("done");
    expect(after.issueRows.find((row) => row.id === seed.oversightIssueId)?.status).toBe("done");
    expect(after.comments).toHaveLength(1); expect(after.activity).toHaveLength(1);
    await reconcile(seed);
    const replay = await state(seed);
    expect(replay.comments).toHaveLength(1); expect(replay.activity).toHaveLength(1);
  });

  it("requires the scoped verified QA row, not display strings", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.delete(missionPlanQaVerdicts).where(eq(missionPlanQaVerdicts.missionId, seed.missionId));
    await expectNoCloseout(seed);
  });
  it("does not close when the latest run failed", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.update(workflowRuns).set({ status: "failed", completedAt: OLD }).where(eq(workflowRuns.id, seed.runId));
    await expectNoCloseout(seed);
  });
  it("does not close with ambiguous supersession lineage", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(missionPlanDecisionSubmissions).values({ companyId: seed.companyId, missionId: seed.missionId,
      planningIssueId: seed.candidateIssueId, decisionHash: `extra-${randomUUID()}`, decision: {}, status: "recorded", sourceCommentId: null });
    await expectNoCloseout(seed);
  });
  it("does not close with a pending mission operator card", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(operatorDecisions).values({ companyId: seed.companyId, requestKey: `card-${randomUUID()}`, requestHash: "h", status: "pending",
      interactionType: "action", title: "card", sourceType: "test", sourceId: "test",
      sourceContext: { missionId: seed.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] }, definition, createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });
  it("does not close inside the sixty-minute mission activity grace", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, seed.replacementIssueId));
    await expectNoCloseout(seed);
  });
  it.each(["wake", "decision", "dispatch"] as const)("does not close for recent %s activity", async (kind) => {
    const seed = await seedCloseoutMission(); const now = new Date();
    if (kind === "wake") await seed.db.insert(agentWakeupRequests).values(agentWakeupValues(seed, now, { status: "completed", finishedAt: now, missionId: seed.missionId }));
    else if (kind === "decision") await seed.db.insert(operatorDecisions).values({ companyId: seed.companyId, requestKey: `done-${randomUUID()}`, requestHash: "h",
      status: "resolved", interactionType: "action", title: "done", sourceType: "test", sourceId: "test",
      sourceContext: { missionId: seed.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] }, definition, createdAt: OLDER, updatedAt: OLDER, resolvedAt: now, resolvedByUserId: "test-user",
      result: { actionId: "approve", outcome: "approve", selectedOptionIds: [], comment: null } });
    else await seed.db.update(workflowStepRuns).set({ lastDispatchAcceptedAt: now }).where(eq(workflowStepRuns.id, seed.stepRunId));
    await expectNoCloseout(seed);
  });
  it("does not close without recorded non-comment structured supersession proof", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.delete(missionPlanDecisionSubmissions).where(and(eq(missionPlanDecisionSubmissions.missionId, seed.missionId), eq(missionPlanDecisionSubmissions.planningIssueId, seed.replacementIssueId)));
    await expectNoCloseout(seed);
  });
  it("does not close when another non-plan issue is open", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(issues).values({ id: randomUUID(), companyId: seed.companyId, missionId: seed.missionId, title: "manual", status: "todo", createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });
  it("does not close with any enabled mission schedule, even without nextRunAt", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(schedules).values({ companyId: seed.companyId, agentId: seed.ownerAgentId, missionId: seed.missionId, cronExpression: "0 9 * * *", enabled: true, nextRunAt: null });
    await expectNoCloseout(seed);
  });
  it("does not close with an unfinished workflow step", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.update(workflowStepRuns).set({ status: "running", completedAt: null }).where(eq(workflowStepRuns.id, seed.stepRunId));
    await expectNoCloseout(seed);
  });
  it("does not close with a live heartbeat linked only by contextSnapshot.issueId", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(heartbeatRuns).values({ companyId: seed.companyId, agentId: seed.ownerAgentId, status: "queued",
      contextSnapshot: { issueId: seed.oversightIssueId }, createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });
  it.each(["queued", "deferred_issue_execution"] as const)("does not close with a step-only %s wake", async (status) => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(agentWakeupRequests).values(agentWakeupValues(seed, OLDER, { status, workflowStepRunId: seed.stepRunId }));
    await expectNoCloseout(seed);
  });
  it("does not close with a queued wake linked only by heartbeat run id", async () => {
    const seed = await seedCloseoutMission();
    const [heart] = await seed.db.insert(heartbeatRuns).values({ companyId: seed.companyId, agentId: seed.ownerAgentId, status: "succeeded",
      contextSnapshot: { missionId: seed.missionId }, createdAt: OLDER, updatedAt: OLDER, startedAt: OLDER, finishedAt: OLD }).returning({ id: heartbeatRuns.id });
    await seed.db.insert(agentWakeupRequests).values(agentWakeupValues(seed, OLDER, { status: "queued", runId: heart.id }));
    await expectNoCloseout(seed);
  });

  it("does not close while a mission workflow run is still pending", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.update(workflowRuns).set({ status: "pending" }).where(eq(workflowRuns.id, seed.runId));
    await expectNoCloseout(seed);
  });
  it("does not close when newest run ordering is tied", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(workflowRuns).values({ id: randomUUID(), workflowId: seed.workflowId, companyId: seed.companyId, missionId: seed.missionId,
      status: "completed", triggeredBy: "test", createdAt: OLDER, startedAt: OLDER, completedAt: OLD });
    await expectNoCloseout(seed);
  });
  it("does not close with a blocked active revision", async () => {
    const seed = await seedCloseoutMission();
    const [artifact] = await seed.db.select().from(missionPlanArtifacts).where(eq(missionPlanArtifacts.id, seed.activeArtifactId));
    await seed.db.update(missionPlanArtifacts).set({ refs: { ...artifact.refs, revisionBlockedUnits: [{ stepId: "blocked" }] } })
      .where(eq(missionPlanArtifacts.id, seed.activeArtifactId));
    await expectNoCloseout(seed);
  });
  it.each(["checkout", "comment"] as const)("does not close for fresh %s activity", async (kind) => {
    const seed = await seedCloseoutMission(); const now = new Date();
    if (kind === "checkout") { await seed.db.update(issues).set({ executionLockedAt: now }).where(eq(issues.id, seed.oversightIssueId)); await expectNoCloseout(seed); return; }
    await seed.db.insert(issueComments).values({ companyId: seed.companyId, issueId: seed.replacementIssueId, body: "fresh", createdAt: now, updatedAt: now });
    await expectOnlyAuditCommentAndMissionActive(seed);
  });

  it.each([3_599_000, 3_600_000])("uses the exact sixty-minute boundary at %sms", async (ageMs) => {
    const seed = await seedCloseoutMission(); const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    await seed.db.update(issues).set({ updatedAt: new Date(now.getTime() - ageMs) }).where(eq(issues.id, seed.replacementIssueId));
    const [mission] = await seed.db.select().from(missions).where(eq(missions.id, seed.missionId));
    const result = await settleMissionWithSupersededExecutorPlans(seed.db, mission, async () => {}, now);
    expect(result?.status ?? "active").toBe(ageMs >= 3_600_000 ? "completed" : "active");
  });

  it("producer-first fence order keeps the competing card pending and blocks closeout", async () => {
    const seed = await seedCloseoutMission(); const key = `producer-${randomUUID()}`; const raceDb = createDb(tempDb!.connectionString);
    const remove = await installSleepTrigger(seed.db, "operator_decisions", key, 0.5);
    try {
      const write = writeCard(raceDb, seed.companyId, seed.missionId, seed.ownerAgentId, key).then(() => "created", (error) => error);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const closing = reconcile(seed);
      expect(await write).toBe("created");
      await closing;
      const rows = await seed.db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, key));
      expect(rows[0]?.status).toBe("pending");
      const after = await state(seed); expect(after.mission.status).toBe("active");
      expect(after.issueRows.find((row) => row.id === seed.oversightIssueId)?.status).toBe("todo");
      expect(after.activity).toHaveLength(0);
    } finally { await remove(); await raceDb.$client.end({ timeout: 5 }); }
  });
  it("settlement-first fence order closes and rejects the competing card", async () => {
    const seed = await seedCloseoutMission(); const key = `settlement-${randomUUID()}`; const raceDb = createDb(tempDb!.connectionString);
    const remove = await installSleepTrigger(seed.db, "issues", seed.candidateIssueId, 0.5);
    try {
      const closing = reconcile(seed);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const write = writeCard(raceDb, seed.companyId, seed.missionId, seed.ownerAgentId, key).then(() => "created", (error) => error);
      expect((await closing).status).toBe("completed");
      const outcome = await write;
      expect(outcome).toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
      const rows = await seed.db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, key));
      expect(rows).toHaveLength(0);
      const after = await state(seed); expect(after.mission.status).toBe("completed");
      expect(after.issueRows.find((row) => row.id === seed.oversightIssueId)?.status).toBe("done");
      expect(after.activity).toHaveLength(1);
    } finally { await remove(); await raceDb.$client.end({ timeout: 5 }); }
  });
  it("does not block another company's producer while the mission fence is held", async () => {
    const seed = await seedCloseoutMission(); const raceDb = createDb(tempDb!.connectionString);
    const otherCompanyId = randomUUID(); const otherMissionId = randomUUID(); const otherAgentId = randomUUID();
    await raceDb.insert(companies).values({ id: otherCompanyId, name: "Other", issuePrefix: `X${otherCompanyId.slice(0, 5)}` });
    await raceDb.insert(agents).values({ id: otherAgentId, companyId: otherCompanyId, name: "Other agent" });
    await raceDb.insert(missions).values({ id: otherMissionId, companyId: otherCompanyId, ownerAgentId: otherAgentId, title: "Other", status: "active" });
    const remove = await installSleepTrigger(seed.db, "issues", seed.candidateIssueId, 1.1);
    try {
      const closing = reconcile(seed);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const write = writeCard(raceDb, otherCompanyId, otherMissionId, otherAgentId).then(() => "created", (error) => error);
      const early = await Promise.race([write, new Promise((resolve) => setTimeout(() => resolve("timeout"), 700))]);
      expect(early).toBe("created");
      expect((await closing).status).toBe("completed");
      expect(await write).toBe("created");
    } finally { await remove(); await raceDb.$client.end({ timeout: 5 }); }
  });
});
