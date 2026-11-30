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
import {
  OLD, OLDER, agentWakeupValues, definition, expectNoCloseout, expectOnlyAuditCommentAndMissionActive,
  hasAdvisoryContention, holdsAdvisoryLock, installSleepTrigger, reconcile, seedCloseoutMission,
  state, waitForAdvisoryRows, writeCard,
} from "./mission-superseded-plan-closeout.fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping superseded-plan closeout tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("mission-superseded-plan-closeout-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });


describeDb("mission superseded executor-plan closeout", () => {
  it.each([false, true])("closes only a proved superseded plan and settles mission (workflow-created=%s)", async (workflowCreated) => {
    const seed = await seedCloseoutMission(tempDb!.connectionString, workflowCreated);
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
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.delete(missionPlanQaVerdicts).where(eq(missionPlanQaVerdicts.missionId, seed.missionId));
    await expectNoCloseout(seed);
  });
  it("does not close when the latest run failed", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(workflowRuns).set({ status: "failed", completedAt: OLD }).where(eq(workflowRuns.id, seed.runId));
    await expectNoCloseout(seed);
  });
  it("does not close with ambiguous supersession lineage", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(missionPlanDecisionSubmissions).values({ companyId: seed.companyId, missionId: seed.missionId,
      planningIssueId: seed.candidateIssueId, decisionHash: `extra-${randomUUID()}`, decision: {}, status: "recorded", sourceCommentId: null });
    await expectNoCloseout(seed);
  });
  it("does not close with a pending mission operator card", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(operatorDecisions).values({ companyId: seed.companyId, requestKey: `card-${randomUUID()}`, requestHash: "h", status: "pending",
      interactionType: "action", title: "card", sourceType: "test", sourceId: "test",
      sourceContext: { missionId: seed.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] }, definition, createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });
  it("does not close inside the sixty-minute mission activity grace", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, seed.replacementIssueId));
    await expectNoCloseout(seed);
  });
  it.each(["wake", "decision", "dispatch"] as const)("does not close for recent %s activity", async (kind) => {
    const seed = await seedCloseoutMission(tempDb!.connectionString); const now = new Date();
    if (kind === "wake") await seed.db.insert(agentWakeupRequests).values(agentWakeupValues(seed, now, { status: "completed", finishedAt: now, missionId: seed.missionId }));
    else if (kind === "decision") await seed.db.insert(operatorDecisions).values({ companyId: seed.companyId, requestKey: `done-${randomUUID()}`, requestHash: "h",
      status: "resolved", interactionType: "action", title: "done", sourceType: "test", sourceId: "test",
      sourceContext: { missionId: seed.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] }, definition, createdAt: OLDER, updatedAt: OLDER, resolvedAt: now, resolvedByUserId: "test-user",
      result: { actionId: "approve", outcome: "approve", selectedOptionIds: [], comment: null } });
    else await seed.db.update(workflowStepRuns).set({ lastDispatchAcceptedAt: now }).where(eq(workflowStepRuns.id, seed.stepRunId));
    await expectNoCloseout(seed);
  });
  it("does not close without recorded non-comment structured supersession proof", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.delete(missionPlanDecisionSubmissions).where(and(eq(missionPlanDecisionSubmissions.missionId, seed.missionId), eq(missionPlanDecisionSubmissions.planningIssueId, seed.replacementIssueId)));
    await expectNoCloseout(seed);
  });
  it("does not close when another non-plan issue is open", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(issues).values({ id: randomUUID(), companyId: seed.companyId, missionId: seed.missionId, title: "manual", status: "todo", createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });
  it("does not close with any enabled mission schedule, even without nextRunAt", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(schedules).values({ companyId: seed.companyId, agentId: seed.ownerAgentId, missionId: seed.missionId, cronExpression: "0 9 * * *", enabled: true, nextRunAt: null });
    await expectNoCloseout(seed);
  });
  it("does not close with an unfinished workflow step", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(workflowStepRuns).set({ status: "running", completedAt: null }).where(eq(workflowStepRuns.id, seed.stepRunId));
    await expectNoCloseout(seed);
  });
  it("does not close with a live heartbeat linked only by contextSnapshot.issueId", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(heartbeatRuns).values({ companyId: seed.companyId, agentId: seed.ownerAgentId, status: "queued",
      contextSnapshot: { issueId: seed.oversightIssueId }, createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });
  it.each(["queued", "deferred_issue_execution"] as const)("does not close with a step-only %s wake", async (status) => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(agentWakeupRequests).values(agentWakeupValues(seed, OLDER, { status, workflowStepRunId: seed.stepRunId }));
    await expectNoCloseout(seed);
  });
  it("does not close with a queued wake linked only by heartbeat run id", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const [heart] = await seed.db.insert(heartbeatRuns).values({ companyId: seed.companyId, agentId: seed.ownerAgentId, status: "succeeded",
      contextSnapshot: { missionId: seed.missionId }, createdAt: OLDER, updatedAt: OLDER, startedAt: OLDER, finishedAt: OLD }).returning({ id: heartbeatRuns.id });
    await seed.db.insert(agentWakeupRequests).values(agentWakeupValues(seed, OLDER, { status: "queued", runId: heart.id }));
    await expectNoCloseout(seed);
  });

  it("does not close with a queued wake linked only by workflow run id", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(agentWakeupRequests).values(agentWakeupValues(seed, OLDER, { status: "queued", workflowRunId: seed.runId }));
    await expectNoCloseout(seed);
  });
  it("does not close with a pending card linked only by snapshot workflow run id", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const sourceContext = { missionId: null, workflowId: null, workflowRunId: null, artifactRefs: [],
      targetSnapshot: { workflowRunId: seed.runId } } as Record<string, unknown>;
    await seed.db.insert(operatorDecisions).values({ companyId: seed.companyId, requestKey: `snapshot-run-${randomUUID()}`, requestHash: "h", status: "pending",
      interactionType: "action", title: "snapshot linked", sourceType: "test", sourceId: "test",
      sourceContext: sourceContext as never, definition, createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });
  it("does not close with a pending card using uppercase mission UUID spelling", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(operatorDecisions).values({ companyId: seed.companyId, requestKey: `upper-${randomUUID()}`, requestHash: "h", status: "pending",
      interactionType: "action", title: "uppercase mission", sourceType: "test", sourceId: "test",
      sourceContext: { missionId: seed.missionId.toUpperCase(), workflowId: null, workflowRunId: null, artifactRefs: [] }, definition,
      createdAt: OLDER, updatedAt: OLDER });
    await expectNoCloseout(seed);
  });
  it("does not close when an older-created run completed within the grace", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString); const now = new Date();
    await seed.db.insert(workflowRuns).values({ id: randomUUID(), workflowId: seed.workflowId, companyId: seed.companyId, missionId: seed.missionId,
      status: "failed", triggeredBy: "test", createdAt: new Date("2025-12-30T00:00:00.000Z"), startedAt: new Date(now.getTime() - 120_000), completedAt: now });
    await expectNoCloseout(seed);
  });
  it("does not close when the scoped QA verdict ledger write is recent", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(missionPlanQaVerdicts).set({ updatedAt: new Date() })
      .where(and(eq(missionPlanQaVerdicts.missionId, seed.missionId), eq(missionPlanQaVerdicts.missionPlanArtifactId, seed.activeArtifactId)));
    await expectNoCloseout(seed);
  });
  it("closes when an older-created failed run and the newer successful run are both old", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(workflowRuns).values({ id: randomUUID(), workflowId: seed.workflowId, companyId: seed.companyId, missionId: seed.missionId,
      status: "failed", triggeredBy: "test", createdAt: new Date("2025-12-30T00:00:00.000Z"), startedAt: OLDER, completedAt: OLDER });
    const result = await reconcile(seed);
    expect(result.status).toBe("completed");
  });

  it("does not close while a mission workflow run is still pending", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(workflowRuns).set({ status: "pending" }).where(eq(workflowRuns.id, seed.runId));
    await expectNoCloseout(seed);
  });
  it("does not close when newest run ordering is tied", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.insert(workflowRuns).values({ id: randomUUID(), workflowId: seed.workflowId, companyId: seed.companyId, missionId: seed.missionId,
      status: "completed", triggeredBy: "test", createdAt: OLDER, startedAt: OLDER, completedAt: OLD });
    await expectNoCloseout(seed);
  });
  it("does not close with a blocked active revision", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const [artifact] = await seed.db.select().from(missionPlanArtifacts).where(eq(missionPlanArtifacts.id, seed.activeArtifactId));
    await seed.db.update(missionPlanArtifacts).set({ refs: { ...artifact.refs, revisionBlockedUnits: [{ stepId: "blocked" }] } })
      .where(eq(missionPlanArtifacts.id, seed.activeArtifactId));
    await expectNoCloseout(seed);
  });
  it.each(["checkout", "comment"] as const)("does not close for fresh %s activity", async (kind) => {
    const seed = await seedCloseoutMission(tempDb!.connectionString); const now = new Date();
    if (kind === "checkout") { await seed.db.update(issues).set({ executionLockedAt: now }).where(eq(issues.id, seed.oversightIssueId)); await expectNoCloseout(seed); return; }
    await seed.db.insert(issueComments).values({ companyId: seed.companyId, issueId: seed.replacementIssueId, body: "fresh", createdAt: now, updatedAt: now });
    await expectOnlyAuditCommentAndMissionActive(seed);
  });

  it.each([3_599_000, 3_600_000])("uses the exact sixty-minute boundary at %sms", async (ageMs) => {
    const seed = await seedCloseoutMission(tempDb!.connectionString); const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    await seed.db.update(issues).set({ updatedAt: new Date(now.getTime() - ageMs) }).where(eq(issues.id, seed.replacementIssueId));
    const [mission] = await seed.db.select().from(missions).where(eq(missions.id, seed.missionId));
    const result = await settleMissionWithSupersededExecutorPlans(seed.db, mission, async () => {}, now);
    expect(result?.status ?? "active").toBe(ageMs >= 3_600_000 ? "completed" : "active");
  });

  it("producer-first fence order keeps the competing card pending and blocks closeout", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString); const key = `producer-${randomUUID()}`; const raceDb = createDb(tempDb!.connectionString);
    const remove = await installSleepTrigger(seed.db, "operator_decisions", key, 0.5);
    try {
      const write = writeCard(raceDb, seed.companyId, seed.missionId, seed.ownerAgentId, key).then(() => "created", (error) => error);
      await waitForAdvisoryRows(seed.db, holdsAdvisoryLock, "producer holds the mission fence");
      const closing = reconcile(seed);
      const contention = await waitForAdvisoryRows(seed.db, hasAdvisoryContention, "closeout waits behind producer");
      expect(new Set(contention.map((row) => row.pid)).size).toBeGreaterThan(1);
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
    const seed = await seedCloseoutMission(tempDb!.connectionString); const key = `settlement-${randomUUID()}`; const raceDb = createDb(tempDb!.connectionString);
    const remove = await installSleepTrigger(seed.db, "issues", seed.candidateIssueId, 0.5);
    try {
      const closing = reconcile(seed);
      await waitForAdvisoryRows(seed.db, holdsAdvisoryLock, "settlement holds the mission fence");
      const write = writeCard(raceDb, seed.companyId, seed.missionId, seed.ownerAgentId, key).then(() => "created", (error) => error);
      const contention = await waitForAdvisoryRows(seed.db, hasAdvisoryContention, "producer waits behind settlement");
      expect(new Set(contention.map((row) => row.pid)).size).toBeGreaterThan(1);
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
    const seed = await seedCloseoutMission(tempDb!.connectionString); const raceDb = createDb(tempDb!.connectionString);
    const otherCompanyId = randomUUID(); const otherMissionId = randomUUID(); const otherAgentId = randomUUID();
    await raceDb.insert(companies).values({ id: otherCompanyId, name: "Other", issuePrefix: `X${otherCompanyId.slice(0, 5)}` });
    await raceDb.insert(agents).values({ id: otherAgentId, companyId: otherCompanyId, name: "Other agent" });
    await raceDb.insert(missions).values({ id: otherMissionId, companyId: otherCompanyId, ownerAgentId: otherAgentId, title: "Other", status: "active" });
    const remove = await installSleepTrigger(seed.db, "issues", seed.candidateIssueId, 1.1);
    try {
      const closing = reconcile(seed);
      await waitForAdvisoryRows(seed.db, holdsAdvisoryLock, "settlement holds the mission fence");
      const write = writeCard(raceDb, otherCompanyId, otherMissionId, otherAgentId).then(() => "created", (error) => error);
      const early = await Promise.race([write, new Promise((resolve) => setTimeout(() => resolve("timeout"), 700))]);
      expect(early).toBe("created");
      expect((await closing).status).toBe("completed");
      expect(await write).toBe("created");
    } finally { await remove(); await raceDb.$client.end({ timeout: 5 }); }
  });
});
