import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, companies, createDb, issueComments, issues, missions,
  operatorDecisionContinuations, operatorDecisions, workflowDefinitions, workflowRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { reconcileStaleMissionHumanCards } from "../services/operator-decision-stale-card-reconciler.js";
import { sweepTerminalAnchorDeadCards } from "../services/operator-decision-dead-card-sweep.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const definition = {
  options: [{ id: "wait", label: "Wait", description: null, facts: [], evidenceRefs: [] }],
  actions: [{ id: "choose", label: "Choose", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true }],
  selection: { min: 1, max: 1 },
  comment: { mode: "optional" as const, label: "Note", placeholder: null, maxLength: 100 },
  approvedScope: [], forbiddenScope: [],
};

async function cancellationReason(db: ReturnType<typeof createDb>, cardId: string) {
  const rows = await db.select().from(activityLog).where(and(
    eq(activityLog.entityId, cardId), eq(activityLog.action, "operator_decision.cancelled")));
  return rows.map((row) => row.details?.reason);
}

describeDb("stale mission human card reconciler", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("stale-card-reconciler-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });
  beforeEach(async () => {
    await db.delete(activityLog);
    await db.delete(operatorDecisionContinuations);
    await db.delete(operatorDecisions);
    await db.delete(workflowTransitionEvents);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Company", issuePrefix: `C${companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner" });
  });

  async function addMission(input: {
    title?: string; status?: string; createdAt?: Date; projectId?: string | null;
  } = {}) {
    const id = randomUUID();
    await db.insert(missions).values({
      id, companyId, ownerAgentId: agentId, title: input.title ?? "Mission",
      status: input.status ?? "active", projectId: input.projectId ?? null,
      createdAt: input.createdAt ?? new Date("2026-11-29T00:00:00Z"),
    });
    return id;
  }

  async function addCard(input: {
    missionId: string; issueStatus?: string; runStatus?: string | null; createdAt?: Date;
    requestKey?: string; title?: string;
  }) {
    const issueId = randomUUID();
    const eventId = randomUUID();
    const cardId = randomUUID();
    const createdAt = input.createdAt ?? new Date("2026-11-29T01:00:00Z");
    await db.insert(issues).values({
      id: issueId, companyId, missionId: input.missionId, title: input.title ?? "Owner action",
      assigneeAgentId: agentId, status: input.issueStatus ?? "todo",
    });
    let workflowRunId: string | null = null;
    if (input.runStatus) {
      const workflowId = randomUUID();
      workflowRunId = randomUUID();
      await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Workflow" });
      await db.insert(workflowRuns).values({
        id: workflowRunId, workflowId, companyId, missionId: input.missionId,
        triggeredBy: "test", status: input.runStatus, createdAt,
      });
    }
    await db.insert(workflowTransitionEvents).values({
      id: eventId, companyId, missionId: input.missionId, issueId,
      eventType: "mission_owner_decision", layer: "mission_owner", decision: "request_input",
      idempotencyKey: `test:${eventId}`, payload: { decision: "request_input" }, createdAt,
    });
    await db.insert(operatorDecisions).values({
      id: cardId, companyId, requestKey: input.requestKey ?? `moi2:${eventId}`, requestHash: randomUUID(),
      priority: "high", interactionType: "single_select", title: "Choose", description: "Choose",
      sourceType: "mission_owner_human_input", sourceId: eventId,
      sourceContext: { missionId: input.missionId, workflowId: null, workflowRunId, artifactRefs: [] },
      issueId, definition, createdAt,
    });
    return { cardId, issueId, eventId, workflowRunId };
  }

  it("cancels a pending card on a terminal mission once and is idempotent", async () => {
    const missionId = await addMission({ status: "completed" });
    const card = await addCard({ missionId });
    const now = new Date("2026-11-30T00:00:00Z");
    const service = operatorDecisionWriteService(db);
    expect(await service.sweepStalePendingCards(now)).toMatchObject({ checked: 1, cancelled: 1 });
    expect(await service.sweepStalePendingCards(now)).toMatchObject({ checked: 0, cancelled: 0 });
    expect(await cancellationReason(db, card.cardId)).toEqual(["mission_terminal"]);
    const [row] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card.cardId));
    expect(row.status).toBe("cancelled");
  });

  it("cancels an old terminal run's card when a newer non-cancelled run replaces it", async () => {
    const missionId = await addMission();
    const card = await addCard({ missionId, runStatus: "failed", createdAt: new Date("2026-11-29T01:00:00Z") });
    const workflowId = randomUUID();
    const replacementRunId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Replacement" });
    await db.insert(workflowRuns).values({
      id: replacementRunId, workflowId, companyId, missionId, triggeredBy: "restart", status: "running",
      createdAt: new Date("2026-11-29T02:00:00Z"),
    });
    expect(await reconcileStaleMissionHumanCards(db)).toMatchObject({ cancelled: 1, cancelledIds: [card.cardId] });
    expect(await cancellationReason(db, card.cardId)).toEqual(["run_replaced"]);
  });

  it("does not cancel an active mission's live open card merely because its escalation run failed", async () => {
    const missionId = await addMission();
    const card = await addCard({ missionId, issueStatus: "blocked", runStatus: "failed" });
    const result = await reconcileStaleMissionHumanCards(db);
    expect(result).toMatchObject({ checked: 1, cancelled: 0, cancelledIds: [] });
    const [row] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card.cardId));
    expect(row.status).toBe("pending");
    expect(await cancellationReason(db, card.cardId)).toEqual([]);
  });

  it("cancels a terminal run card when there is no live open anchor", async () => {
    const missionId = await addMission();
    const card = await addCard({ missionId, issueStatus: "cancelled", runStatus: "failed" });
    expect(await reconcileStaleMissionHumanCards(db)).toMatchObject({ cancelled: 1, cancelledIds: [card.cardId] });
    expect(await cancellationReason(db, card.cardId)).toEqual(["run_terminal"]);
  });

  it("supersedes the older same-series request-input card when a newer cycle has a pending replacement", async () => {
    const projectId = null;
    const oldMissionId = await addMission({
      title: "2026-11-29 service-onboarding — suversal/warehouse", projectId,
      createdAt: new Date("2026-11-29T00:00:00Z"),
    });
    const newMissionId = await addMission({
      title: "2026-11-30 service-onboarding — suversal/warehouse", projectId,
      createdAt: new Date("2026-11-30T00:00:00Z"),
    });
    const oldCard = await addCard({ missionId: oldMissionId, createdAt: new Date("2026-11-29T01:00:00Z") });
    const newCard = await addCard({ missionId: newMissionId, createdAt: new Date("2026-11-30T01:00:00Z") });
    expect(await reconcileStaleMissionHumanCards(db)).toMatchObject({ cancelled: 1, cancelledIds: [oldCard.cardId] });
    expect(await cancellationReason(db, oldCard.cardId)).toEqual([`superseded_by:${newCard.cardId}`]);
    const [replacement] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, newCard.cardId));
    expect(replacement.status).toBe("pending");
    expect(await reconcileStaleMissionHumanCards(db)).toMatchObject({ cancelled: 0 });
  });

  it("terminal-anchor sweep expires a fresh done-anchor card without waiting for the 24h TTL", async () => {
    const missionId = await addMission();
    const card = await addCard({ missionId, issueStatus: "done", createdAt: new Date() });
    const result = await sweepTerminalAnchorDeadCards(db, new Date(), 0);
    expect(result).toEqual({ checked: 1, cancelled: 1 });
    expect(await cancellationReason(db, card.cardId)).toEqual(["anchor-issue-terminal"]);
  });
});
