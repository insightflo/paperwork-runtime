import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues, missions,
  operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import type { OperatorDecisionDefinition } from "@paperwork/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";
import {
  createOwnerUnblockCapEscalationCard,
  ensureOwnerUnblockCapEscalation,
} from "../services/missions/owner-unblock-cap-escalation.js";
import {
  canEmitSystemBackstopCard,
  isMechanicalSystemBackstopCard,
} from "../services/missions/dead-target-owner-liveness.js";
import { MAX_SOURCE_ANCHORS } from "../services/missions/unblock-source-eligibility.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/missions/dead-target-card-live-events.js", () => ({ publishDeadTargetLoopLiveEvent: vi.fn() }));

type World = Awaited<ReturnType<typeof seedWorld>>;
const mechanicalTypes = ["mission_owner_dead_target_escalation", "mission_owner_unblock_cap_escalation"] as const;

function decisionDefinition(symptom: string): OperatorDecisionDefinition {
  return {
    options: [], actions: [{ id: "approve", label: "승인", outcome: "approve", tone: "primary", requiresSelection: false }],
    selection: null, comment: { mode: "disabled", label: null, placeholder: null, maxLength: 500 },
    approvedScope: [], forbiddenScope: [], humanReview: {
      schemaVersion: "human-review-v1", symptom, decisionSubject: "오너 판단", evidence: [], interpretation: "구조화 판단",
      impact: { ifApproved: "승인", ifRejected: "반려", ifWrong: "재확인" }, unresolvedFacts: [], questions: [],
      recommendedNextStep: "오너 결정", requiredReviewer: "operator",
    },
  };
}

async function seedWorld(db: Db, controlAssignee = false) {
  const key = randomUUID().slice(0, 8);
  const [company] = await db.insert(companies).values({ name: `CARD2-${key}`, issuePrefix: `C2${key.slice(0, 4)}` }).returning();
  const companyId = company.id;
  const [ownerAgent] = await db.insert(agents).values({ companyId, name: `owner-${key}` }).returning();
  const [controlAgent] = await db.insert(agents).values({ companyId, name: `control-${key}` }).returning();
  const [workerAgent] = await db.insert(agents).values({ companyId, name: `worker-${key}` }).returning();
  const [mission] = await db.insert(missions).values({ companyId, ownerAgentId: ownerAgent.id, title: `mission-${key}`, status: "active" }).returning();
  const [definition] = await db.insert(workflowDefinitions).values({ companyId, name: `wf-${key}`, stepsJson: [{ id: "execute", title: "Execute", type: "execute" }] }).returning();
  const [run] = await db.insert(workflowRuns).values({ companyId, workflowId: definition.id, missionId: mission.id, status: "failed", triggeredBy: "test" }).returning();
  const assigneeAgentId = controlAssignee ? controlAgent.id : ownerAgent.id;
  const [oversight] = await db.insert(issues).values({
    companyId, missionId: mission.id, title: `oversight-${key}`, status: "todo", assigneeAgentId,
    originKind: "mission_main_executor_oversight", originId: mission.id,
  }).returning();
  const [source] = await db.insert(issues).values({
    companyId, missionId: mission.id, title: `source-${key}`, status: "blocked", assigneeAgentId: workerAgent.id,
    originKind: "workflow_execution", originRunId: run.id,
  }).returning();
  const [ownerAction] = await db.insert(issues).values({
    companyId, missionId: mission.id, title: `owner-action-${key}`, status: "blocked", assigneeAgentId: ownerAgent.id,
    originKind: "mission_main_executor_unblock", originId: source.id,
  }).returning();
  const [latestAnchor] = await db.insert(issues).values({
    companyId, missionId: mission.id, title: `latest-anchor-${key}`, status: "done", assigneeAgentId: ownerAgent.id,
    originKind: "mission_main_executor_unblock", originId: source.id,
  }).returning();
  await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "execute", status: "skipped", issueId: source.id });
  return { companyId, mission, ownerAgent, controlAgent, workerAgent, oversight, source, ownerAction, latestAnchor, workflowRunId: run.id };
}

function deadTargetInput(w: World) {
  return {
    companyId: w.companyId, missionId: w.mission.id, ownerAgentId: w.ownerAgent.id, loopKey: "card2_contract",
    anchors: [w.ownerAction, w.oversight], ownerActionIssueId: w.ownerAction.id, sourceIssueId: w.source.id,
    workflowRunId: w.workflowRunId, reason: "CARD-2 gate contract test", evidence: "contract fixture",
  };
}

async function produceCap(db: Db, w: World) {
  const escalation = await ensureOwnerUnblockCapEscalation(db, {
    mission: w.mission, source: w.source, latestAnchor: w.latestAnchor, visibleAnchors: MAX_SOURCE_ANCHORS, workflowRunId: null,
  });
  if (escalation) await createOwnerUnblockCapEscalationCard(db, { mission: w.mission, source: w.source, escalation });
  return escalation;
}

async function backstopState(db: Db, companyId: string) {
  const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
  const events = await db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId), inArray(workflowTransitionEvents.eventType, [...mechanicalTypes])));
  return { cards, events };
}

async function insertRun(db: Db, w: World, agentId: string, status = "running") {
  const [run] = await db.insert(heartbeatRuns).values({
    companyId: w.companyId, agentId, issueId: w.source.id, status, startedAt: new Date(), updatedAt: new Date(),
    contextSnapshot: { missionId: w.mission.id },
  }).returning();
  return run;
}

describe("CARD-2 shared system-backstop gate", () => {
  const support = getEmbeddedPostgresTestSupport();
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase(support, "paperwork_card2_gate_test");
    db = createDb(database.connectionString);
  });
  afterAll(async () => { await database?.cleanup(); });

  it("active owner heartbeat defers both mechanical producers", async () => {
    const w = await seedWorld(db);
    await insertRun(db, w, w.ownerAgent.id);
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("owner-run-active");
    expect(await produceCap(db, w)).toBeNull();
    const state = await backstopState(db, w.companyId);
    expect(state.cards).toHaveLength(0);
    expect(state.events).toHaveLength(0);
  });

  it("live control-assignee wakeup defers and coalesced wakeup does not", async () => {
    const w = await seedWorld(db, true);
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: w.companyId, agentId: w.controlAgent.id, source: "test", status: "queued",
      missionId: w.mission.id, issueId: w.oversight.id, updatedAt: new Date(),
    }).returning();
    await expect(canEmitSystemBackstopCard(db, {
      companyId: w.companyId, missionId: w.mission.id, ownerAgentId: w.ownerAgent.id,
    })).resolves.toMatchObject({ allow: false, reason: "owner_wakeup_active", wakeupId: wake.id });
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("owner-run-active");
    await db.update(agentWakeupRequests).set({ status: "coalesced", finishedAt: new Date() }).where(eq(agentWakeupRequests.id, wake.id));
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("card-created");
  });

  it("pending owner-authored card suppresses while ordinary worker execution does not", async () => {
    const w = await seedWorld(db);
    const [decisionEvent] = await db.insert(workflowTransitionEvents).values({
      companyId: w.companyId, missionId: w.mission.id, issueId: w.ownerAction.id,
      eventType: "mission_owner_decision", layer: "mission_owner_recovery", decision: "escalate",
    }).returning();
    const [card] = await db.insert(operatorDecisions).values({
      companyId: w.companyId, requestKey: `moi1:${randomUUID()}`, requestHash: randomUUID(), interactionType: "single_select",
      title: "owner-authored", description: "", sourceType: "mission_owner_human_input", sourceId: decisionEvent.id,
      sourceContext: { missionId: w.mission.id, workflowId: null, workflowRunId: null, artifactRefs: [] },
      issueId: w.ownerAction.id, requestedByAgentId: w.ownerAgent.id, definition: decisionDefinition("구체적인 오너 질문"),
      continuationMode: "issue_current_assignee",
    }).returning();
    expect(await isMechanicalSystemBackstopCard(db, w.companyId, card)).toBe(false);
    await expect(canEmitSystemBackstopCard(db, { companyId: w.companyId, missionId: w.mission.id }))
      .resolves.toMatchObject({ allow: false, reason: "owner_card_pending", operatorDecisionId: card.id });
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("owner-card-pending");

    const isolated = await seedWorld(db);
    await insertRun(db, isolated, isolated.workerAgent.id);
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(isolated))).reason).toBe("card-created");
  });

  it("terminal owner heartbeat allows both producers and their cards classify as mechanical", async () => {
    const w = await seedWorld(db);
    const run = await insertRun(db, w, w.ownerAgent.id);
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), settledAt: new Date() })
      .where(eq(heartbeatRuns.id, run.id));
    expect(await produceCap(db, w)).not.toBeNull();
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("card-created");
    const state = await backstopState(db, w.companyId);
    expect(state.cards).toHaveLength(2);
    expect(state.events).toHaveLength(2);
    await expect(Promise.all(state.cards.map((card) => isMechanicalSystemBackstopCard(db, w.companyId, card))))
      .resolves.toEqual([true, true]);
  });
});
