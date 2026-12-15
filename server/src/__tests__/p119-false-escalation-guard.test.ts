import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { missionService } from "../services/missions.js";
import {
  ensureStaleNativeRunBackstop,
  resolveNativeWorkflowRunLastActivityAt,
} from "../services/missions/mission-stale-native-run-backstop.js";
import {
  ensureDeadTargetHumanEscalation,
  OWNER_DEAD_TARGET_ESCALATION_EVENT,
  OWNER_DECISION_NOT_APPLIED_EVENT,
} from "../services/missions/mission-owner-dead-target-loop.js";
import { PRE_BACKSTOP_OWNER_WAKE_EVENT } from "../services/missions/dead-target-owner-liveness.js";

const heartbeatMock = vi.hoisted(() => ({ wakeup: vi.fn() }));
vi.mock("../services/heartbeat.js", () => ({ heartbeatService: () => ({ wakeup: heartbeatMock.wakeup }) }));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type World = {
  companyId: string; ownerAgentId: string; workerAgentId: string;
  missionId: string; oversightId: string; workflowId: string;
};

async function seedWorld(db: ReturnType<typeof createDb>, name: string): Promise<World> {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  const oversightId = randomUUID();
  const workflowId = randomUUID();
  await db.insert(companies).values({ id: companyId, name, issuePrefix: randomUUID().slice(0, 6).toUpperCase() });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: "Worker", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${name} mission`, status: "active" });
  await db.insert(issues).values({
    id: oversightId, companyId, missionId, assigneeAgentId: ownerAgentId,
    originKind: "mission_main_executor_oversight", status: "in_progress", title: "[OVERSIGHT] mission",
  });
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: `${name} workflow`,
    stepsJson: [{ id: "step-1", name: "Step 1", dependencies: [] }, { id: "step-2", name: "Step 2", dependencies: ["step-1"] }],
  });
  return { companyId, ownerAgentId, workerAgentId, missionId, oversightId, workflowId };
}

async function seedCancelledRunDeadTarget(
  db: ReturnType<typeof createDb>,
  w: World,
  t0: Date,
  activeStatus?: "running" | "pending",
  t1?: Date,
) {
  const oldRunId = randomUUID();
  const sourceIssueId = randomUUID();
  const ownerActionId = randomUUID();
  await db.insert(issues).values([
    { id: sourceIssueId, companyId: w.companyId, missionId: w.missionId, assigneeAgentId: w.workerAgentId, originKind: "workflow_execution", status: "done", title: "Old source", createdAt: t0 },
    { id: ownerActionId, companyId: w.companyId, missionId: w.missionId, assigneeAgentId: w.ownerAgentId, originKind: "mission_main_executor_unblock", originId: sourceIssueId, status: "blocked", title: "Owner unblock", createdAt: t0 },
  ]);
  await db.insert(workflowRuns).values([
    { id: oldRunId, workflowId: w.workflowId, companyId: w.companyId, missionId: w.missionId, status: "cancelled", triggeredBy: "test", createdAt: t0 },
    ...(activeStatus && t1 ? [{ id: randomUUID(), workflowId: w.workflowId, companyId: w.companyId, missionId: w.missionId, status: activeStatus, triggeredBy: "test", createdAt: t1 }] : []),
  ]);
  await db.insert(workflowStepRuns).values({ workflowRunId: oldRunId, stepId: "step-1", status: "skipped", issueId: sourceIssueId });
  return {
    sourceIssueId,
    ownerActionId,
    input: {
      companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
      loopKey: "retry_source_issue",
      anchors: [{ id: ownerActionId, status: "blocked", title: "Owner unblock", identifier: null }],
      ownerActionIssueId: ownerActionId, sourceIssueId,
      reason: "dead target", evidence: "source_terminal",
    },
  };
}

describeDb("P1-19 false human escalation guards", () => {
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("p119-false-escalation-");
    db = createDb(pg.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await pg?.cleanup();
  });

  const companyCards = (companyId: string) =>
    db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
  const companyEscalationEvents = (companyId: string) =>
    db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.eventType, OWNER_DEAD_TARGET_ESCALATION_EVENT),
    ));

  const runStaleBackstop = (w: World, runId: string, startedAt: Date, now: Date,
    stepRows: Parameters<typeof ensureStaleNativeRunBackstop>[1]["stepRows"]) => ensureStaleNativeRunBackstop(db, {
    companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
    ownerActionIssue: { id: w.oversightId, status: "in_progress", title: "[OVERSIGHT] mission", identifier: null },
    runId, runStatus: "running", staleAfterMinutes: 30, lastObservedAt: startedAt, now, stepRows,
  });

  it("A1: produces 0 stale_native_run cards/findings when Step 1 completed 1m ago on a 2h-old run", async () => {
    const w = await seedWorld(db, "A1 Fresh Step");
    const now = new Date("2026-12-06T12:00:00.000Z");
    const startedAt = new Date(now.getTime() - 120 * 60_000);
    const step1CompletedAt = new Date(now.getTime() - 1 * 60_000);
    const runId = randomUUID();
    await db.insert(workflowRuns).values({
      id: runId, workflowId: w.workflowId, companyId: w.companyId, missionId: w.missionId,
      status: "running", triggeredBy: "test", startedAt, createdAt: startedAt,
    });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "step-1", status: "completed", startedAt, completedAt: step1CompletedAt },
      { workflowRunId: runId, stepId: "step-2", status: "pending" },
    ]);

    const lastActivity = await resolveNativeWorkflowRunLastActivityAt(db, {
      companyId: w.companyId, runId, fallbackObservedAt: startedAt,
    });
    expect(lastActivity?.getTime()).toBe(step1CompletedAt.getTime());

    await runStaleBackstop(w, runId, startedAt, now, [
      { stepRun: { workflowRunId: runId, stepId: "step-1", status: "completed" } },
      { stepRun: { workflowRunId: runId, stepId: "step-2", status: "pending" } },
    ]);
    const sup = await missionService(db).runMainExecutorSupervision({
      missionId: w.missionId, staleAfterMinutes: 30, now,
      applyOwnerDecisionActions: false, dispatchOwnerDecisionWakeups: false,
    });
    expect(sup.findings.some((f) => f.startsWith("stale_execution_unit:"))).toBe(false);
    expect(await companyCards(w.companyId)).toHaveLength(0);
    expect(await companyEscalationEvents(w.companyId)).toHaveLength(0);
  });

  it("A2: creates stale_native_run card when latest real activity was 45m ago (>30m threshold), ignoring escalation/not_applied events", async () => {
    const w = await seedWorld(db, "A2 Truly Stale");
    const now = new Date("2026-12-06T12:00:00.000Z");
    const startedAt = new Date(now.getTime() - 120 * 60_000);
    const step1CompletedAt = new Date(now.getTime() - 45 * 60_000);
    const runId = randomUUID();
    await db.insert(workflowRuns).values({
      id: runId, workflowId: w.workflowId, companyId: w.companyId, missionId: w.missionId,
      status: "running", triggeredBy: "test", startedAt, createdAt: startedAt,
    });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "step-1", status: "completed", startedAt, completedAt: step1CompletedAt },
      { workflowRunId: runId, stepId: "step-2", status: "pending" },
    ]);
    await db.insert(workflowTransitionEvents).values({
      companyId: w.companyId, missionId: w.missionId, workflowRunId: runId,
      eventType: OWNER_DECISION_NOT_APPLIED_EVENT, layer: "mission_owner_recovery",
      createdAt: new Date(now.getTime() - 2 * 60_000),
    });

    const stepRows = [
      { stepRun: { workflowRunId: runId, stepId: "step-1", status: "completed" } },
      { stepRun: { workflowRunId: runId, stepId: "step-2", status: "pending" } },
    ];
    heartbeatMock.wakeup.mockClear();
    await runStaleBackstop(w, runId, startedAt, now, stepRows);
    expect(await companyCards(w.companyId)).toHaveLength(0);
    expect(await companyEscalationEvents(w.companyId)).toHaveLength(0);
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
    expect(heartbeatMock.wakeup).toHaveBeenCalledWith(w.ownerAgentId, expect.objectContaining({
      reason: "pre_backstop_owner_turn_before_backstop",
      payload: expect.objectContaining({ missionId: w.missionId, issueId: w.oversightId }),
      contextSnapshot: expect.objectContaining({ missionId: w.missionId, issueId: w.oversightId }),
    }));
    const preWakeEvents = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, w.companyId),
      eq(workflowTransitionEvents.eventType, PRE_BACKSTOP_OWNER_WAKE_EVENT),
    ));
    expect(preWakeEvents).toHaveLength(1);
    expect(preWakeEvents[0]!.workflowRunId).toBeNull();

    await db.insert(heartbeatRuns).values({
      companyId: w.companyId, agentId: w.ownerAgentId, issueId: w.oversightId, status: "succeeded",
      startedAt: new Date(step1CompletedAt.getTime() + 60_000), finishedAt: new Date(step1CompletedAt.getTime() + 120_000),
      contextSnapshot: { missionId: w.missionId, issueId: w.oversightId },
    });
    await runStaleBackstop(w, runId, startedAt, now, stepRows);
    const cards = await companyCards(w.companyId);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.definition.humanReview?.symptom ?? cards[0]!.prompt).toBeTruthy();
    expect(await companyEscalationEvents(w.companyId)).toHaveLength(1);
    expect(heartbeatMock.wakeup).toHaveBeenCalledTimes(1);
  });

  it("A3: produces 0 stale_native_run cards when step timestamps are nulled on resume and resume event occurred 2m ago", async () => {
    const w = await seedWorld(db, "A3 Resumed Run");
    const now = new Date("2026-12-06T12:00:00.000Z");
    const startedAt = new Date(now.getTime() - 180 * 60_000);
    const resumedAt = new Date(now.getTime() - 2 * 60_000);
    const runId = randomUUID();
    await db.insert(workflowRuns).values({
      id: runId, workflowId: w.workflowId, companyId: w.companyId, missionId: w.missionId,
      status: "running", triggeredBy: "test", startedAt, createdAt: startedAt,
    });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "step-1", status: "pending", startedAt: null, completedAt: null },
      { workflowRunId: runId, stepId: "step-2", status: "pending", startedAt: null, completedAt: null },
    ]);
    await db.insert(workflowTransitionEvents).values({
      companyId: w.companyId, missionId: w.missionId, workflowRunId: runId,
      eventType: "workflow_authority_transition", layer: "workflow_resume",
      reasonCode: "workflow_resume_reset", createdAt: resumedAt,
    });

    await runStaleBackstop(w, runId, startedAt, now, [
      { stepRun: { workflowRunId: runId, stepId: "step-1", status: "pending" } },
    ]);
    expect(await companyCards(w.companyId)).toHaveLength(0);
    expect(await companyEscalationEvents(w.companyId)).toHaveLength(0);
  });

  it.each(["running", "pending"] as const)(
    "B1: suppresses first-time and :after: re-escalation for cancelled run when newer top-level %s run exists",
    async (activeStatus) => {
      const w1 = await seedWorld(db, `B1-first-${activeStatus}`);
      const t0 = new Date("2026-12-06T10:00:00.000Z");
      const t1 = new Date("2026-12-06T10:05:00.000Z");
      const first = await seedCancelledRunDeadTarget(db, w1, t0, activeStatus, t1);
      await expect(ensureDeadTargetHumanEscalation(db, first.input))
        .resolves.toEqual({ ensured: false, reason: "superseded-by-newer-active-run" });
      expect(await companyCards(w1.companyId)).toHaveLength(0);
      expect(await companyEscalationEvents(w1.companyId)).toHaveLength(0);

      // Re-escalation (:after:) after cancelling an old card must also be suppressed once a newer active run starts.
      const w2 = await seedWorld(db, `B1-after-${activeStatus}`);
      const second = await seedCancelledRunDeadTarget(db, w2, t0);
      await expect(ensureDeadTargetHumanEscalation(db, second.input))
        .resolves.toEqual({ ensured: true, reason: "card-created" });
      const [priorCard] = await companyCards(w2.companyId);
      await db.update(operatorDecisions).set({ status: "cancelled", cancelledAt: t1 })
        .where(eq(operatorDecisions.id, priorCard!.id));
      await db.insert(workflowRuns).values({
        id: randomUUID(), workflowId: w2.workflowId, companyId: w2.companyId, missionId: w2.missionId,
        status: activeStatus, triggeredBy: "test", createdAt: t1,
      });
      await db.insert(workflowTransitionEvents).values({
        companyId: w2.companyId, missionId: w2.missionId, issueId: second.ownerActionId,
        eventType: OWNER_DECISION_NOT_APPLIED_EVENT, layer: "mission_owner_recovery",
        idempotencyKey: `not-applied:${randomUUID()}`, createdAt: new Date(t1.getTime() + 60_000),
      });

      await expect(ensureDeadTargetHumanEscalation(db, second.input))
        .resolves.toEqual({ ensured: false, reason: "superseded-by-newer-active-run" });
      expect(await companyCards(w2.companyId)).toHaveLength(1);
      expect(await companyEscalationEvents(w2.companyId)).toHaveLength(1);
    },
  );

  it("B2: still creates card when only old cancelled/failed runs exist with no newer active run", async () => {
    const w = await seedWorld(db, "B2 No Active Run");
    const { input } = await seedCancelledRunDeadTarget(db, w, new Date("2026-12-06T10:00:00.000Z"));
    await expect(ensureDeadTargetHumanEscalation(db, input)).resolves.toEqual({ ensured: true, reason: "card-created" });
    expect(await companyCards(w.companyId)).toHaveLength(1);
  });

  it("B3: does not self-suppress when the dead target belongs to the active running run itself", async () => {
    const w = await seedWorld(db, "B3 Self No Suppress");
    const t0 = new Date("2026-12-06T10:00:00.000Z");
    const activeRunId = randomUUID();
    const sourceIssueId = randomUUID();
    const ownerActionId = randomUUID();
    await db.insert(issues).values([
      { id: sourceIssueId, companyId: w.companyId, missionId: w.missionId, assigneeAgentId: w.workerAgentId, originKind: "workflow_execution", originRunId: activeRunId, status: "done", title: "Own dead source", createdAt: t0 },
      { id: ownerActionId, companyId: w.companyId, missionId: w.missionId, assigneeAgentId: w.ownerAgentId, originKind: "mission_main_executor_unblock", originId: sourceIssueId, status: "blocked", title: "Owner unblock", createdAt: t0 },
    ]);
    await db.insert(workflowRuns).values({
      id: activeRunId, workflowId: w.workflowId, companyId: w.companyId, missionId: w.missionId,
      status: "running", triggeredBy: "test", createdAt: t0,
    });
    await db.insert(workflowStepRuns).values({ workflowRunId: activeRunId, stepId: "step-1", status: "completed", issueId: sourceIssueId });

    await expect(ensureDeadTargetHumanEscalation(db, {
      companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
      loopKey: "retry_source_issue",
      anchors: [{ id: ownerActionId, status: "blocked", title: "Owner unblock", identifier: null }],
      ownerActionIssueId: ownerActionId, sourceIssueId,
      reason: "dead target", evidence: "source_terminal",
    })).resolves.toEqual({ ensured: true, reason: "card-created" });
    expect(await companyCards(w.companyId)).toHaveLength(1);
  });
});
