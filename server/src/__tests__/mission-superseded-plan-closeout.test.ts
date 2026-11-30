import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, companies, createDb, heartbeatRuns, issueComments, issues,
  missionPlanArtifacts, missionPlanDecisionSubmissions, missions, operatorDecisions,
  schedules, workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";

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
  const oldHash = `old-${randomUUID()}`; const newHash = `new-${randomUUID()}`;
  await db.insert(companies).values({ id: companyId, name: "Closeout Co", issuePrefix: `C${companyId.slice(0, 5)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  await db.insert(missions).values({
    id: missionId, companyId, ownerAgentId, title: "Closeout mission",
    description: workflowCreated ? `Created automatically for workflow run: ${runId}` : "ordinary mission",
    status: "active", startedAt: OLDER, createdAt: OLDER, updatedAt: OLDER,
  });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "paqo", stepsJson: [], createdAt: OLDER, updatedAt: OLDER });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId, missionId, status: "completed", triggeredBy: "test", createdAt: OLDER, startedAt: OLDER, completedAt: OLD });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: "step-1", status: "completed", startedAt: OLDER, completedAt: OLD });
  const issueRows = [
    { id: candidateIssueId, title: "[PLAN] old", status: "todo", completedAt: null },
    { id: replacementIssueId, title: "[PLAN] replacement", status: "done", completedAt: OLD },
    { id: oversightIssueId, title: "oversight", status: "todo", completedAt: null },
  ] as const;
  for (const row of issueRows) await db.insert(issues).values({
    id: row.id, companyId, missionId, title: row.title, status: row.status,
    originKind: row.id === oversightIssueId ? "mission_main_executor_oversight" : "mission_main_executor_plan",
    assigneeAgentId: ownerAgentId, createdAt: OLDER, updatedAt: OLDER, completedAt: row.completedAt,
  });
  const ownerRef = (planningIssueId: string, decisionHash: string) => ({ planningIssueId, commentId: null, decisionHash });
  await db.insert(missionPlanArtifacts).values([
    { id: randomUUID(), companyId, missionId, revision: 1, status: "superseded", ownerAgentId, missionGoal: "goal", refs: { ownerPlanDecision: ownerRef(candidateIssueId, oldHash) }, createdAt: OLDER, updatedAt: OLDER },
    { id: randomUUID(), companyId, missionId, revision: 2, status: "active", ownerAgentId, missionGoal: "goal", refs: {
      ownerPlanDecision: ownerRef(replacementIssueId, newHash),
      paqoWorkflow: { decisionHash: newHash, workflowRunId: runId },
      planQa: { status: "pass", verdict: "pass" },
    }, createdAt: OLDER, updatedAt: OLDER },
  ]);
  for (const [planningIssueId, decisionHash] of [[candidateIssueId, oldHash], [replacementIssueId, newHash]] as const) {
    await db.insert(missionPlanDecisionSubmissions).values({
      companyId, missionId, planningIssueId, decisionHash, decision: {}, status: "recorded", sourceCommentId: null, createdAt: OLDER, updatedAt: OLDER,
    });
  }
  return { db, companyId, missionId, ownerAgentId, workflowId, runId, stepRunId, candidateIssueId, replacementIssueId, oversightIssueId, oldHash, newHash };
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

describeDb("mission superseded executor-plan closeout", () => {
  it.each([false, true])("closes only a proved superseded plan and settles mission (workflow-created=%s)", async (workflowCreated) => {
    const seed = await seedCloseoutMission(workflowCreated);
    const result = await reconcile(seed);
    expect(result.status).toBe("completed");
    const after = await state(seed);
    expect(after.mission.status).toBe("completed");
    expect(after.issueRows.find((row) => row.id === seed.candidateIssueId)?.status).toBe("done");
    expect(after.issueRows.find((row) => row.id === seed.oversightIssueId)?.status).toBe("done");
    expect(after.comments).toHaveLength(1);
    expect(after.activity).toHaveLength(1);
    await reconcile(seed);
    const replay = await state(seed);
    expect(replay.comments).toHaveLength(1);
    expect(replay.activity).toHaveLength(1);
  });

  it("does not close when the latest run failed", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.update(workflowRuns).set({ status: "failed", completedAt: OLD }).where(eq(workflowRuns.id, seed.runId));
    await expectNoCloseout(seed);
  });

  it("does not close with a pending mission operator card", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(operatorDecisions).values({
      companyId: seed.companyId, requestKey: `card-${randomUUID()}`, requestHash: "h", status: "pending",
      interactionType: "action", title: "card", sourceType: "test", sourceId: "test",
      sourceContext: { missionId: seed.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] },
      definition: { options: [], actions: [], selection: null, comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 }, approvedScope: [], forbiddenScope: [] },
      createdAt: OLDER, updatedAt: OLDER,
    });
    await expectNoCloseout(seed);
  });

  it("does not close inside the sixty-minute mission activity grace", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, seed.replacementIssueId));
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

  it("does not close with a live mission-linked heartbeat", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.insert(heartbeatRuns).values({ companyId: seed.companyId, agentId: seed.ownerAgentId, issueId: seed.oversightIssueId, status: "queued", contextSnapshot: { missionId: seed.missionId }, createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });

  it("serialization-conflict race with a new card leaves all closeout writes uncommitted", async () => {
    const seed = await seedCloseoutMission();
    await seed.db.$client.unsafe(`
      create or replace function p020_sleep_on_plan_close() returns trigger language plpgsql as $$
      begin if NEW.id = '${seed.candidateIssueId}'::uuid and NEW.status = 'done' then perform pg_sleep(0.25); end if; return NEW; end $$;
      drop trigger if exists p020_sleep_plan_close on issues;
      create trigger p020_sleep_plan_close before update on issues for each row execute function p020_sleep_on_plan_close();
    `);
    try {
      const closing = reconcile(seed);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const raceDb = createDb(tempDb!.connectionString);
      await raceDb.insert(operatorDecisions).values({
        companyId: seed.companyId, requestKey: `race-${randomUUID()}`, requestHash: "h", status: "pending",
        interactionType: "action", title: "race card", sourceType: "test", sourceId: "test",
        sourceContext: { missionId: seed.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] },
        definition: { options: [], actions: [], selection: null, comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 }, approvedScope: [], forbiddenScope: [] },
      });
      await raceDb.$client.end();
      const result = await closing;
      expect(result.status).toBe("active");
      const after = await state(seed);
      expect(after.mission.status).toBe("active");
      expect(after.issueRows.find((row) => row.id === seed.candidateIssueId)?.status).toBe("todo");
      expect(after.comments).toHaveLength(0);
      expect(after.activity).toHaveLength(0);
    } finally {
      await seed.db.$client.unsafe("drop trigger if exists p020_sleep_plan_close on issues; drop function if exists p020_sleep_on_plan_close()");
    }
  });
});
