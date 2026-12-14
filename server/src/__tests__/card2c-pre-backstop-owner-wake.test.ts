import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues, missions,
  operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import type { OperatorDecisionDefinition } from "@paperwork/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { ensureStaleNativeRunBackstop } from "../services/missions/mission-stale-native-run-backstop.js";
import {
  ensureDeadTargetHumanEscalation,
  OWNER_DEAD_TARGET_ESCALATION_EVENT,
} from "../services/missions/mission-owner-dead-target-loop.js";
import {
  canEmitSystemBackstopCard,
  PRE_BACKSTOP_OWNER_WAKE_EVENT,
  wakeMissionOwnerForPostCancelTurn,
} from "../services/missions/dead-target-owner-liveness.js";

const heartbeatMock = vi.hoisted(() => ({ wakeup: vi.fn() }));
vi.mock("../services/heartbeat.js", () => ({ heartbeatService: () => ({ wakeup: heartbeatMock.wakeup }) }));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/missions/dead-target-card-live-events.js", () => ({ publishDeadTargetLoopLiveEvent: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type World = {
  companyId: string;
  ownerAgentId: string;
  workerAgentId: string;
  missionId: string;
  oversightId: string;
  workflowId: string;
  runId: string;
  now: Date;
  startedAt: Date;
  failureAt: Date;
  stepRows: Parameters<typeof ensureStaleNativeRunBackstop>[1]["stepRows"];
};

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

function makeStepRows(runId: string): World["stepRows"] {
  return [
    { stepRun: { workflowRunId: runId, stepId: "step-1", status: "completed" } },
    { stepRun: { workflowRunId: runId, stepId: "step-2", status: "pending" } },
  ];
}

async function seedWorld(db: Db, label: string): Promise<World> {
  const key = randomUUID().slice(0, 8);
  const now = new Date();
  const startedAt = new Date(now.getTime() - 120 * 60_000);
  const failureAt = new Date(now.getTime() - 45 * 60_000);
  const ids = {
    companyId: randomUUID(), ownerAgentId: randomUUID(), workerAgentId: randomUUID(),
    missionId: randomUUID(), oversightId: randomUUID(), workflowId: randomUUID(), runId: randomUUID(),
  };
  await db.insert(companies).values({ id: ids.companyId, name: `${label}-${key}`, issuePrefix: `C${key.slice(0, 5).toUpperCase()}` });
  await db.insert(agents).values([
    { id: ids.ownerAgentId, companyId: ids.companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: ids.workerAgentId, companyId: ids.companyId, name: "Worker", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: ids.missionId, companyId: ids.companyId, ownerAgentId: ids.ownerAgentId, title: `${label} mission`, status: "active" });
  await db.insert(issues).values({
    id: ids.oversightId, companyId: ids.companyId, missionId: ids.missionId, assigneeAgentId: ids.ownerAgentId,
    originKind: "mission_main_executor_oversight", status: "in_progress", title: "[OVERSIGHT] mission",
  });
  await db.insert(workflowDefinitions).values({
    id: ids.workflowId, companyId: ids.companyId, name: `${label} workflow`,
    stepsJson: [{ id: "step-1", name: "Step 1", dependencies: [] }, { id: "step-2", name: "Step 2", dependencies: ["step-1"] }],
  });
  await db.insert(workflowRuns).values({
    id: ids.runId, workflowId: ids.workflowId, companyId: ids.companyId, missionId: ids.missionId,
    status: "running", triggeredBy: "test", startedAt, createdAt: startedAt,
  });
  await db.insert(workflowStepRuns).values([
    { workflowRunId: ids.runId, stepId: "step-1", status: "completed", startedAt, completedAt: failureAt },
    { workflowRunId: ids.runId, stepId: "step-2", status: "pending" },
  ]);
  return { ...ids, now, startedAt, failureAt, stepRows: makeStepRows(ids.runId) };
}

function runStaleTick(db: Db, w: World) {
  return ensureStaleNativeRunBackstop(db, {
    companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
    ownerActionIssue: { id: w.oversightId, status: "in_progress", title: "[OVERSIGHT] mission", identifier: null },
    runId: w.runId, runStatus: "running", staleAfterMinutes: 30,
    lastObservedAt: w.startedAt, now: w.now, stepRows: w.stepRows,
  });
}

function deadTargetInput(w: World): Parameters<typeof ensureDeadTargetHumanEscalation>[1] {
  return {
    companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId, loopKey: "stale_native_run",
    anchors: [{ id: w.oversightId, status: "in_progress", title: "[OVERSIGHT] mission", identifier: null }],
    ownerActionIssueId: w.oversightId, sourceIssueId: null, workflowRunId: w.runId,
    failureObservedAt: w.failureAt, now: w.now, reason: "stale native run", evidence: `run=${w.runId}`,
  };
}

function companyCards(db: Db, companyId: string) {
  return db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
}
function preWakeEvents(db: Db, companyId: string) {
  return db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.eventType, PRE_BACKSTOP_OWNER_WAKE_EVENT),
  ));
}
function escalationEvents(db: Db, companyId: string) {
  return db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.eventType, OWNER_DEAD_TARGET_ESCALATION_EVENT),
  ));
}
async function runFirstTick(db: Db, w: World) {
  await runStaleTick(db, w);
  const events = await preWakeEvents(db, w.companyId);
  expect(events).toHaveLength(1);
  expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
  return events[0]!;
}
async function insertOwnerCard(db: Db, w: World) {
  const [decisionEvent] = await db.insert(workflowTransitionEvents).values({
    companyId: w.companyId, missionId: w.missionId, issueId: w.oversightId,
    eventType: "mission_owner_decision", layer: "mission_owner_recovery", decision: "escalate",
  }).returning();
  const [card] = await db.insert(operatorDecisions).values({
    companyId: w.companyId, requestKey: `moi2:${randomUUID()}`, requestHash: randomUUID(), interactionType: "single_select",
    title: "owner-authored", description: "", sourceType: "mission_owner_human_input", sourceId: decisionEvent!.id,
    sourceContext: { missionId: w.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] },
    issueId: w.oversightId, requestedByAgentId: w.ownerAgentId, definition: decisionDefinition("구체적인 오너 질문"),
    continuationMode: "issue_current_assignee",
  }).returning();
  return card!;
}

describeDb("CARD-2c pre-backstop owner wake gate", () => {
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("card2c-pre-backstop-");
    db = createDb(pg.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await pg?.cleanup(); });
  beforeEach(() => { heartbeatMock.wakeup.mockReset(); });

  it("1. first stale tick defers the card and wakes the owner once without workflowRunId", async () => {
    const w = await seedWorld(db, "first-tick");
    await runStaleTick(db, w);
    expect(await companyCards(db, w.companyId)).toHaveLength(0);
    expect(await escalationEvents(db, w.companyId)).toHaveLength(0);
    const events = await preWakeEvents(db, w.companyId);
    expect(events).toHaveLength(1);
    expect(events[0]!.workflowRunId).toBeNull();
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
    expect(heartbeatMock.wakeup).toHaveBeenCalledWith(w.ownerAgentId, expect.objectContaining({
      reason: "pre_backstop_owner_turn_before_backstop",
      payload: expect.objectContaining({ missionId: w.missionId, issueId: w.oversightId }),
      contextSnapshot: expect.objectContaining({ missionId: w.missionId, issueId: w.oversightId }),
    }));
  });

  it.each(["backlog", "blocked"] as const)("1b. %s oversight still wakes for pre-backstop and post-cancel turns", async (status) => {
    const w = await seedWorld(db, `${status}-oversight`);
    await db.update(issues).set({ status }).where(eq(issues.id, w.oversightId));
    await runStaleTick(db, w);
    expect(await preWakeEvents(db, w.companyId)).toHaveLength(1);
    await expect(wakeMissionOwnerForPostCancelTurn(db, {
      companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
      issueId: w.oversightId, cancelledDecisionId: randomUUID(),
    })).resolves.toBe(true);
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(2);
    expect(heartbeatMock.wakeup).toHaveBeenNthCalledWith(1, w.ownerAgentId, expect.objectContaining({
      reason: "pre_backstop_owner_turn_before_backstop",
    }));
    expect(heartbeatMock.wakeup).toHaveBeenNthCalledWith(2, w.ownerAgentId, expect.objectContaining({
      reason: "post_cancel_owner_turn_before_backstop",
    }));
  });

  it("2. repeated tick with a fresh claim is idempotent and still defers", async () => {
    const w = await seedWorld(db, "fresh-claim");
    await runStaleTick(db, w);
    await runStaleTick(db, w);
    await expect(ensureDeadTargetHumanEscalation(db, deadTargetInput(w)))
      .resolves.toEqual({ ensured: false, reason: "owner-turn-pending-before-backstop" });
    expect(await companyCards(db, w.companyId)).toHaveLength(0);
    expect(await preWakeEvents(db, w.companyId)).toHaveLength(1);
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
  });

  it.each(["skipped", "failed", "cancelled", "timed_out"] as const)(
    "3. terminal pre-backstop wakeup %s lets the next tick create the backstop card",
    async (status) => {
      const w = await seedWorld(db, `wake-${status}`);
      const claim = await runFirstTick(db, w);
      await db.insert(agentWakeupRequests).values({
        companyId: w.companyId, agentId: w.ownerAgentId, source: "test", status, missionId: w.missionId,
        issueId: w.oversightId, idempotencyKey: claim.idempotencyKey, finishedAt: new Date(),
      });
      await runStaleTick(db, w);
      expect(await companyCards(db, w.companyId)).toHaveLength(1);
      expect(await escalationEvents(db, w.companyId)).toHaveLength(1);
      expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
    },
  );

  it("4. a claim older than the owner-execution stale window lets the backstop through", async () => {
    const w = await seedWorld(db, "stale-claim");
    const claim = await runFirstTick(db, w);
    await db.update(workflowTransitionEvents)
      .set({ createdAt: new Date(w.now.getTime() - 16 * 60_000) })
      .where(eq(workflowTransitionEvents.id, claim.id));
    await runStaleTick(db, w);
    expect(await companyCards(db, w.companyId)).toHaveLength(1);
    expect(await escalationEvents(db, w.companyId)).toHaveLength(1);
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
  });

  it("5. a completed post-failure owner turn without a card lets the backstop through", async () => {
    const w = await seedWorld(db, "owner-finished");
    await runFirstTick(db, w);
    await db.insert(heartbeatRuns).values({
      companyId: w.companyId, agentId: w.ownerAgentId, issueId: w.oversightId, status: "succeeded",
      startedAt: new Date(w.failureAt.getTime() + 60_000), finishedAt: new Date(w.failureAt.getTime() + 120_000),
      contextSnapshot: { missionId: w.missionId, issueId: w.oversightId },
    });
    await runStaleTick(db, w);
    expect(await companyCards(db, w.companyId)).toHaveLength(1);
    expect(await escalationEvents(db, w.companyId)).toHaveLength(1);
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
  });

  it("6. a concrete owner-authored pending card blocks the mechanical backstop", async () => {
    const w = await seedWorld(db, "owner-card");
    await runFirstTick(db, w);
    const ownerCard = await insertOwnerCard(db, w);
    await expect(ensureDeadTargetHumanEscalation(db, deadTargetInput(w)))
      .resolves.toEqual({ ensured: false, reason: "owner-card-pending" });
    await runStaleTick(db, w);
    const cards = await companyCards(db, w.companyId);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.id).toBe(ownerCard.id);
    expect(await escalationEvents(db, w.companyId)).toHaveLength(0);
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
  });

  it("7. callers omitting failureObservedAt keep the backward-compatible immediate allow", async () => {
    const w = await seedWorld(db, "legacy-caller");
    await expect(canEmitSystemBackstopCard(db, {
      companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
    })).resolves.toEqual({ allow: true });
    expect(heartbeatMock.wakeup).not.toHaveBeenCalled();
    expect(await preWakeEvents(db, w.companyId)).toHaveLength(0);
    expect(await companyCards(db, w.companyId)).toHaveLength(0);
  });
});
