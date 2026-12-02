import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, companies, createDb, heartbeatRuns, issueComments, issues, missions,
  operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { readTargetSnapshot } from "../services/operator-decision-currentness.js";
import { collectRootCauseResolution } from "../services/operator-decision-root-cause-resolution.js";
import { logger } from "../middleware/logger.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const definition = {
  options: [{ id: "one", label: "One", description: null, facts: [], evidenceRefs: [] }],
  actions: [{ id: "choose", label: "Choose", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true }],
  selection: { min: 1, max: 1 }, comment: { mode: "optional" as const, label: null, placeholder: null, maxLength: 100 },
  approvedScope: [], forbiddenScope: [],
  humanReview: { schemaVersion: "human-review-v1" as const, decisionSubject: "card", evidence: [],
    interpretation: "check", impact: { ifApproved: "a", ifRejected: "b", ifWrong: "c" }, unresolvedFacts: [],
    questions: ["ok?"], recommendedNextStep: "check", requiredReviewer: "human-operator" },
};

describeDb("P0-28 R1 resolved-card detargeting", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("r1-card-detarget-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });
  beforeEach(async () => {
    for (const table of [activityLog, workflowTransitionEvents, issueComments, operatorDecisions,
      workflowStepRuns, workflowRuns, workflowDefinitions, heartbeatRuns, issues, missions, agents, companies]) {
      await db.delete(table);
    }
  });

  async function seedMission() {
    const ids = { companyId: randomUUID(), ownerAgentId: randomUUID(), missionId: randomUUID(),
      sourceIssueId: randomUUID(), ownerActionIssueId: randomUUID(), runId: randomUUID(),
      workflowId: randomUUID(), stepRunId: randomUUID(), heartbeatRunId: randomUUID() };
    await db.insert(companies).values({ id: ids.companyId, name: "R1", issuePrefix: `R${ids.companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: ids.ownerAgentId, companyId: ids.companyId, name: "Owner" });
    await db.insert(missions).values({ id: ids.missionId, companyId: ids.companyId, ownerAgentId: ids.ownerAgentId, title: "Mission", status: "active" });
    await db.insert(issues).values([
      { id: ids.sourceIssueId, companyId: ids.companyId, missionId: ids.missionId, title: "Source", status: "blocked", originKind: "workflow_execution", assigneeAgentId: ids.ownerAgentId },
      { id: ids.ownerActionIssueId, companyId: ids.companyId, missionId: ids.missionId, title: "Owner", status: "in_progress", originKind: "mission_main_executor_unblock", originId: ids.sourceIssueId, assigneeAgentId: ids.ownerAgentId },
    ]);
    await db.insert(workflowDefinitions).values({ id: ids.workflowId, companyId: ids.companyId, missionId: ids.missionId, name: "wf", stepsJson: [] });
    await db.insert(workflowRuns).values({ id: ids.runId, workflowId: ids.workflowId, companyId: ids.companyId, missionId: ids.missionId, triggeredBy: "test", status: "failed" });
    await db.insert(workflowStepRuns).values({ id: ids.stepRunId, workflowRunId: ids.runId, stepId: "image", issueId: ids.sourceIssueId, status: "failed" });
    await db.insert(heartbeatRuns).values({ id: ids.heartbeatRunId, companyId: ids.companyId, agentId: ids.ownerAgentId, issueId: ids.ownerActionIssueId, status: "running" });
    await db.update(issues).set({ checkoutRunId: ids.heartbeatRunId }).where(eq(issues.id, ids.ownerActionIssueId));
    return ids;
  }

  async function insertCard(ids: Awaited<ReturnType<typeof seedMission>>, key = randomUUID(), status = "pending", missionId = ids.missionId, snapshotRunId = ids.runId) {
    const [card] = await db.insert(operatorDecisions).values({
      companyId: ids.companyId, requestKey: key, requestHash: randomUUID(), status, priority: "high",
      interactionType: "single_select", title: "Human", description: "human", sourceType: "mission_owner_human_input",
      sourceId: randomUUID(), sourceContext: { missionId, workflowId: null, workflowRunId: ids.runId, artifactRefs: [],
        targetSnapshot: { issueId: ids.ownerActionIssueId, issueStatus: "in_progress", workflowRunId: snapshotRunId, stepRunId: ids.stepRunId } },
      issueId: ids.ownerActionIssueId, requestedByAgentId: ids.ownerAgentId, definition, continuationMode: "issue_current_assignee",
      ...(status === "resolved" ? { result: { actionId: "choose", outcome: "submit", selectedOptionIds: ["one"], comment: null }, resolvedByUserId: "board", resolvedAt: new Date() } : {}),
    }).returning();
    return card!;
  }

  async function seedThreeRunRetrySuccess(ids: Awaited<ReturnType<typeof seedMission>>) {
    const baseMs = Date.parse("2026-11-30T12:00:00.000Z");
    await db.update(workflowRuns).set({ createdAt: new Date(baseMs) }).where(eq(workflowRuns.id, ids.runId));
    await db.insert(workflowRuns).values([
      { id: randomUUID(), workflowId: ids.workflowId, companyId: ids.companyId, missionId: ids.missionId,
        triggeredBy: "test", status: "failed", createdAt: new Date(baseMs + 60_000) },
      { id: randomUUID(), workflowId: ids.workflowId, companyId: ids.companyId, missionId: ids.missionId,
        triggeredBy: "test", status: "completed", createdAt: new Date(baseMs + 120_000), completedAt: new Date(baseMs + 120_000) },
    ]);
  }

  it("cancels a pending card once the upstream target step succeeded, with durable audit and idempotent re-sweep", async () => {
    const ids = await seedMission();
    const card = await insertCard(ids);
    await db.update(workflowStepRuns).set({ status: "completed", completedAt: new Date() }).where(eq(workflowStepRuns.id, ids.stepRunId));
    await expect(operatorDecisionWriteService(db).sweepStalePendingCards()).resolves.toMatchObject({ checked: 1, cancelled: 1 });
    const [after] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card.id));
    expect(after?.status).toBe("cancelled");
    const activities = await db.select().from(activityLog).where(eq(activityLog.entityId, card.id));
    expect(activities.at(-1)?.details).toMatchObject({ reason: "root_cause_resolved", resolutionEvidence: "upstream_step_succeeded" });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, ids.ownerActionIssueId));
    expect(comments.some((comment) => comment.body.includes("root_cause_resolved"))).toBe(true);
    await expect(operatorDecisionWriteService(db).sweepStalePendingCards()).resolves.toMatchObject({ checked: 0, cancelled: 0 });
  });

  it("cancels a pending card when a newer retry run succeeds across three dated workflow runs", async () => {
    const ids = await seedMission();
    await seedThreeRunRetrySuccess(ids);
    const card = await insertCard(ids);
    const snapshot = readTargetSnapshot(card.sourceContext);
    expect(snapshot).not.toBeNull();
    const runs = await db.select({ id: workflowRuns.id }).from(workflowRuns).where(eq(workflowRuns.missionId, ids.missionId));
    expect(runs).toHaveLength(3);
    await expect(collectRootCauseResolution(db, ids.companyId, snapshot!)).resolves.toBe("retry_succeeded");
    await expect(operatorDecisionWriteService(db).sweepStalePendingCards()).resolves.toMatchObject({ checked: 1, cancelled: 1 });
    const [after] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card.id));
    expect(after?.status).toBe("cancelled");
    const activities = await db.select().from(activityLog).where(eq(activityLog.entityId, card.id));
    expect(activities.at(-1)?.details).toMatchObject({ reason: "root_cause_resolved", resolutionEvidence: "retry_succeeded" });
  });

  it("isolates a failing stale-card candidate and continues cancelling remaining candidates", async () => {
    const ids = await seedMission();
    await seedThreeRunRetrySuccess(ids);
    const badMissionId = randomUUID();
    await db.insert(missions).values({ id: badMissionId, companyId: ids.companyId, ownerAgentId: ids.ownerAgentId, title: "Bad mission", status: "active" });
    const bad = await insertCard(ids, randomUUID(), "pending", badMissionId, "not-a-uuid");
    const good = await insertCard(ids);
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    let result: unknown;
    try {
      result = await operatorDecisionWriteService(db).sweepStalePendingCards();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ operatorDecisionId: bad.id, companyId: ids.companyId }),
        "Operator decision stale-card candidate sweep failed",
      );
    } finally {
      warnSpy.mockRestore();
    }
    expect(result).toMatchObject({ checked: 2, cancelled: 1 });
    const [badAfter] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, bad.id));
    const [goodAfter] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, good.id));
    expect(badAfter?.status).toBe("pending");
    expect(goodAfter?.status).toBe("cancelled");
  });

  it("leaves an answered card untouched even when its target later succeeds", async () => {
    const ids = await seedMission();
    const card = await insertCard(ids, randomUUID(), "resolved");
    await db.update(workflowStepRuns).set({ status: "completed", completedAt: new Date() }).where(eq(workflowStepRuns.id, ids.stepRunId));
    await operatorDecisionWriteService(db).sweepStalePendingCards();
    const [after] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card.id));
    expect(after?.status).toBe("resolved");
  });

  it("owner cancel_human_card cancels its own mission card with audit, while another mission card conflicts", async () => {
    const ids = await seedMission();
    const own = await insertCard(ids);
    const actor = { actorType: "agent" as const, actorId: ids.ownerAgentId, agentId: ids.ownerAgentId, runId: ids.heartbeatRunId };
    const result = await submitMissionOwnerDecision({ db, issueId: ids.ownerActionIssueId, actor,
      data: { decision: "cancel_human_card", recoveryTarget: { kind: "human_card", operatorDecisionId: own.id }, reason: "imagegen grant resolved" } });
    expect(result.submission.recoveryTarget).toMatchObject({ kind: "human_card", operatorDecisionId: own.id });
    const [after] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, own.id));
    expect(after?.status).toBe("cancelled");
    const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, own.id));
    expect(audit.at(-1)?.details).toMatchObject({ reason: "owner_cancel_human_card", decision: "cancel_human_card" });
    const foreignMission = randomUUID();
    await db.insert(missions).values({ id: foreignMission, companyId: ids.companyId, ownerAgentId: ids.ownerAgentId, title: "Foreign", status: "active" });
    const foreignIds = { ...ids, missionId: foreignMission };
    const foreignCard = await insertCard(foreignIds, randomUUID());
    await expect(submitMissionOwnerDecision({ db, issueId: ids.ownerActionIssueId, actor,
      data: { decision: "cancel_human_card", recoveryTarget: { kind: "human_card", operatorDecisionId: foreignCard.id }, reason: "cross mission" } }))
      .rejects.toMatchObject({ status: 409 });
  });
});
