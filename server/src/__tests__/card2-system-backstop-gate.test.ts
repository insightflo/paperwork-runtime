import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues, missions,
  operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import type { OperatorDecisionDefinition } from "@paperwork/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { createOwnerUnblockCapEscalationCard, ensureOwnerUnblockCapEscalation } from "../services/missions/owner-unblock-cap-escalation.js";
import { canEmitSystemBackstopCard, isMechanicalSystemBackstopCard, postCancelOwnerWakeKey } from "../services/missions/dead-target-owner-liveness.js";
import { emitTerminalMissionHumanOperatorReport } from "../services/missions/terminal-mission-human-operator-alert.js";
import { MAX_SOURCE_ANCHORS } from "../services/missions/unblock-source-eligibility.js";

const heartbeatMock = vi.hoisted(() => ({ wakeup: vi.fn() }));
vi.mock("../services/heartbeat.js", () => ({ heartbeatService: () => ({ wakeup: heartbeatMock.wakeup }) }));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/missions/dead-target-card-live-events.js", () => ({ publishDeadTargetLoopLiveEvent: vi.fn() }));

type World = Awaited<ReturnType<typeof seedWorld>>;
const mechanicalTypes = ["mission_owner_dead_target_escalation", "mission_owner_unblock_cap_escalation", "terminal_mission_human_operator_report"] as const;

function decisionDefinition(symptom: string): OperatorDecisionDefinition {
  return {
    options: [], actions: [{ id: "approve", label: "승인", outcome: "approve", tone: "primary", requiresSelection: false }],
    selection: null, comment: { mode: "disabled", label: null, placeholder: null, maxLength: 500 },
    approvedScope: [], forbiddenScope: [], humanReview: {
      schemaVersion: "human-review-v1", symptom, decisionSubject: "오너 판단", evidence: [], interpretation: "구조화 판단",
      impact: { ifApproved: "승인", ifRejected: "반려", ifWrong: "재확인" }, unresolvedFacts: [], questions: [], recommendedNextStep: "오너 결정", requiredReviewer: "operator",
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
function terminalInput(w: World): Parameters<typeof emitTerminalMissionHumanOperatorReport>[1] {
  return {
    expectedCompanyId: w.companyId, expectedMissionId: w.mission.id,
    issue: {
      id: w.ownerAction.id, companyId: w.companyId, missionId: w.mission.id, originKind: "mission_main_executor_unblock",
      originId: w.source.id, title: w.ownerAction.title, identifier: w.ownerAction.identifier,
    },
    missionTitle: w.mission.title, sourceIssueIdentifier: w.source.identifier, workflowRunId: w.workflowRunId,
    failedRuns: [{ id: w.workflowRunId, status: "failed", errorCode: "adapter_failed" }], retryAttempts: null, retryMaxRetries: null,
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
async function insertCancelledCard(db: Db, w: World, cancelledAt: Date) {
  const [card] = await db.insert(operatorDecisions).values({
    companyId: w.companyId, requestKey: `moi2:${randomUUID()}`, requestHash: randomUUID(), interactionType: "single_select",
    status: "cancelled", cancelledAt, title: "cancelled owner card", description: "", sourceType: "mission_owner_human_input",
    sourceId: randomUUID(), sourceContext: { missionId: w.mission.id, workflowId: null, workflowRunId: null, artifactRefs: [] },
    issueId: w.ownerAction.id, requestedByAgentId: w.ownerAgent.id, definition: decisionDefinition("취소된 오너 카드"),
    continuationMode: "issue_current_assignee",
  }).returning();
  return card;
}

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("CARD-2 shared system-backstop gate", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperwork-card2-gate-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });
  beforeEach(() => { heartbeatMock.wakeup.mockReset(); });

  it("active owner heartbeat defers all mechanical producers", async () => {
    const w = await seedWorld(db);
    await insertRun(db, w, w.ownerAgent.id);
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("owner-run-active");
    expect(await produceCap(db, w)).toBeNull();
    await expect(emitTerminalMissionHumanOperatorReport(db, terminalInput(w)))
      .resolves.toMatchObject({ emitted: false, reason: "owner_run_active" });
    const state = await backstopState(db, w.companyId);
    expect(state.cards).toHaveLength(0);
    expect(state.events).toHaveLength(0);
  });

  it("live control-assignee wakeup defers and coalesced wakeup does not", async () => {
    const w = await seedWorld(db, true);
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: w.companyId, agentId: w.controlAgent.id, source: "test", status: "queued",
      missionId: w.mission.id, issueId: w.oversight.id, finishedAt: null, updatedAt: new Date(),
    }).returning();
    await expect(canEmitSystemBackstopCard(db, { companyId: w.companyId, missionId: w.mission.id, ownerAgentId: w.ownerAgent.id }))
      .resolves.toMatchObject({ allow: false, reason: "owner_wakeup_active", wakeupId: wake.id });
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("owner-run-active");
    expect(await produceCap(db, w)).toBeNull();
    await expect(emitTerminalMissionHumanOperatorReport(db, terminalInput(w)))
      .resolves.toMatchObject({ emitted: false, reason: "owner_wakeup_active" });
    expect(await backstopState(db, w.companyId)).toMatchObject({ cards: [], events: [] });
    await db.update(agentWakeupRequests).set({ status: "coalesced", finishedAt: new Date() }).where(eq(agentWakeupRequests.id, wake.id));
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("card-created");
  });

  it("live owner wakeup defers terminal emission", async () => {
    const w = await seedWorld(db);
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: w.companyId, agentId: w.ownerAgent.id, source: "test", status: "queued",
      missionId: w.mission.id, issueId: w.oversight.id, finishedAt: null, updatedAt: new Date(),
    }).returning();
    await expect(canEmitSystemBackstopCard(db, { companyId: w.companyId, missionId: w.mission.id }))
      .resolves.toMatchObject({ allow: false, reason: "owner_wakeup_active", wakeupId: wake.id });
    await expect(emitTerminalMissionHumanOperatorReport(db, terminalInput(w)))
      .resolves.toMatchObject({ emitted: false, reason: "owner_wakeup_active" });
  });

  it("pending owner-authored card suppresses producers while ordinary worker execution does not", async () => {
    const w = await seedWorld(db);
    const [decisionEvent] = await db.insert(workflowTransitionEvents).values({
      companyId: w.companyId, missionId: w.mission.id, issueId: w.ownerAction.id,
      eventType: "mission_owner_decision", layer: "mission_owner_recovery", decision: "escalate",
    }).returning();
    const [card] = await db.insert(operatorDecisions).values({
      companyId: w.companyId, requestKey: `moi2:${randomUUID()}`, requestHash: randomUUID(), interactionType: "single_select",
      title: "owner-authored", description: "", sourceType: "mission_owner_human_input", sourceId: decisionEvent.id,
      sourceContext: { missionId: w.mission.id, workflowId: null, workflowRunId: null, artifactRefs: [] },
      issueId: w.ownerAction.id, requestedByAgentId: w.ownerAgent.id, definition: decisionDefinition("구체적인 오너 질문"),
      continuationMode: "issue_current_assignee",
    }).returning();
    expect(await isMechanicalSystemBackstopCard(db, w.companyId, card)).toBe(false);
    await expect(canEmitSystemBackstopCard(db, { companyId: w.companyId, missionId: w.mission.id }))
      .resolves.toMatchObject({ allow: false, reason: "owner_card_pending", operatorDecisionId: card.id });
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("owner-card-pending");
    expect(await ensureOwnerUnblockCapEscalation(db, {
      mission: w.mission, source: w.source, latestAnchor: w.latestAnchor, visibleAnchors: MAX_SOURCE_ANCHORS, workflowRunId: null,
    })).toBeNull();
    await expect(emitTerminalMissionHumanOperatorReport(db, terminalInput(w)))
      .resolves.toMatchObject({ emitted: false, reason: "owner_card_pending" });
    const isolated = await seedWorld(db);
    await insertRun(db, isolated, isolated.workerAgent.id);
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(isolated))).reason).toBe("card-created");
  });

  it("blank moi1 fallback card does not suppress the shared gate", async () => {
    const w = await seedWorld(db);
    await db.insert(operatorDecisions).values({
      companyId: w.companyId, requestKey: `moi1:${randomUUID()}`, requestHash: randomUUID(), interactionType: "single_select",
      title: "blank fallback", description: "", sourceType: "mission_owner_human_input", sourceId: randomUUID(),
      sourceContext: { missionId: w.mission.id, workflowId: null, workflowRunId: null, artifactRefs: [] },
      issueId: w.ownerAction.id, requestedByAgentId: w.ownerAgent.id, definition: decisionDefinition(""), continuationMode: "issue_current_assignee",
    });
    await expect(canEmitSystemBackstopCard(db, { companyId: w.companyId, missionId: w.mission.id })).resolves.toEqual({ allow: true });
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

  it("failed owner run lets terminal report emit a mechanical backstop card", async () => {
    const w = await seedWorld(db);
    const run = await insertRun(db, w, w.ownerAgent.id);
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), settledAt: new Date() })
      .where(eq(heartbeatRuns.id, run.id));
    const result = await emitTerminalMissionHumanOperatorReport(db, terminalInput(w));
    expect(result.emitted).toBe(true);
    expect(result.card).toEqual({ ensured: true, reason: "card-created" });
    const state = await backstopState(db, w.companyId);
    expect(state.cards).toHaveLength(1);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]?.eventType).toBe("terminal_mission_human_operator_report");
    await expect(isMechanicalSystemBackstopCard(db, w.companyId, state.cards[0]!)).resolves.toBe(true);
  });

  it("cancelled owner card defers all producers and wakes the owner exactly once across repeated ticks", async () => {
    const w = await seedWorld(db);
    const cancelAt = new Date();
    const priorRun = await insertRun(db, w, w.ownerAgent.id);
    await db.update(heartbeatRuns).set({
      status: "failed", startedAt: new Date(cancelAt.getTime() - 2_000), finishedAt: new Date(cancelAt.getTime() - 1_000),
    }).where(eq(heartbeatRuns.id, priorRun.id));
    const cancelled = await insertCancelledCard(db, w, cancelAt);
    for (let tick = 0; tick < 2; tick += 1) {
      await expect(canEmitSystemBackstopCard(db, { companyId: w.companyId, missionId: w.mission.id }))
        .resolves.toMatchObject({ allow: false, reason: "owner_turn_pending_after_cancel", cancelledDecisionId: cancelled.id, cancelledAt: cancelAt });
      expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("owner-turn-pending-after-cancel");
      expect(await produceCap(db, w)).toBeNull();
      await expect(emitTerminalMissionHumanOperatorReport(db, terminalInput(w)))
        .resolves.toMatchObject({ emitted: false, reason: "owner_turn_pending_after_cancel" });
    }
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
    expect(heartbeatMock.wakeup).toHaveBeenCalledWith(w.ownerAgent.id, expect.objectContaining({
      reason: "post_cancel_owner_turn_before_backstop", idempotencyKey: postCancelOwnerWakeKey(cancelled.id),
    }));
    expect(await backstopState(db, w.companyId)).toMatchObject({ cards: [expect.objectContaining({ id: cancelled.id })], events: [] });
    expect((await backstopState(db, w.companyId)).cards).toHaveLength(1);
  });

  it.each(["started", "finished"] as const)("owner run %s after cancel allows the backstop again", async (kind) => {
    const w = await seedWorld(db);
    const cancelAt = new Date();
    await insertCancelledCard(db, w, cancelAt);
    const after = new Date(cancelAt.getTime() + 1_000);
    const before = new Date(cancelAt.getTime() - 1_000);
    const run = await insertRun(db, w, w.ownerAgent.id, "queued");
    await db.update(heartbeatRuns).set(kind === "started"
      ? { status: "cancelled", startedAt: after, finishedAt: null }
      : { status: "failed", startedAt: before, finishedAt: after }).where(eq(heartbeatRuns.id, run.id));
    await expect(canEmitSystemBackstopCard(db, { companyId: w.companyId, missionId: w.mission.id })).resolves.toEqual({ allow: true });
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("card-created");
    expect(heartbeatMock.wakeup).not.toHaveBeenCalled();
  });

  it.each([false, true])("post-commit owner unblock wake records heartbeat idempotency when callback=%s", async (withCallback) => {
    const w = await seedWorld(db), callback = vi.fn();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, w.ownerAction.id));
    await db.insert(issues).values({ companyId: w.companyId, missionId: w.mission.id, title: `third-anchor-${w.mission.id}`, status: "cancelled", assigneeAgentId: w.ownerAgent.id, originKind: "mission_main_executor_unblock", originId: w.source.id });
    const cancelled = await insertCancelledCard(db, w, new Date()); heartbeatMock.wakeup.mockReset();
    await createOwnerActions({ db, deps: withCallback ? { onOwnerActionCreated: callback } : {} }).ensureMainExecutorUnblockIssue(w.mission, w.source);
    await vi.waitFor(() => expect(heartbeatMock.wakeup).toHaveBeenCalledWith(w.ownerAgent.id, expect.objectContaining({ idempotencyKey: postCancelOwnerWakeKey(cancelled.id), reason: "post_cancel_owner_turn_before_backstop" })), { timeout: 5000 });
    expect(callback).not.toHaveBeenCalled();
  });

  it.each(["skipped", "failed", "cancelled", "timed_out"] as const)("post-cancel wake ending %s allows the backstop without deadlock", async (status) => {
    const w = await seedWorld(db);
    const cancelled = await insertCancelledCard(db, w, new Date());
    await db.insert(agentWakeupRequests).values({
      companyId: w.companyId, agentId: w.ownerAgent.id, source: "test", status, missionId: w.mission.id,
      issueId: w.oversight.id, idempotencyKey: postCancelOwnerWakeKey(cancelled.id), finishedAt: new Date(),
    });
    await expect(canEmitSystemBackstopCard(db, { companyId: w.companyId, missionId: w.mission.id })).resolves.toEqual({ allow: true });
    expect((await ensureDeadTargetHumanEscalation(db, deadTargetInput(w))).reason).toBe("card-created");
    expect(heartbeatMock.wakeup).not.toHaveBeenCalled();
  });
});
