import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueComments,
  issues,
  missions,
  operatorDecisionContinuations,
  operatorDecisions,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { buildOwnerReplanAppliedIdempotencyKey } from "../services/missions/owner-replan-application.js";
import {
  formatCandidateRosterLines,
  listCompanyExecutionCandidates,
} from "../services/missions/mission-execution-candidates.js";
import { buildRevisionMissionPlanningDescription } from "../services/missions/mission-revision-planning.js";
import { missionPlanTemplateService } from "../services/missions/mission-plan-templates.js";

const heartbeatWakeup = vi.hoisted(() => vi.fn(async () => ({ id: "wakeup-request" })));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return { ...actual, heartbeatService: () => ({ wakeup: heartbeatWakeup }) };
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type World = { companyId: string; ownerAgentId: string; missionId: string; ownerActionIssueId: string };

function definition() {
  return {
    options: [
      { id: "replan-mission", label: "재계획", description: null, facts: [], evidenceRefs: [] },
      { id: "retry-revised-input", label: "입력 보완 후 재시도", description: null, facts: [], evidenceRefs: [] },
    ],
    actions: [{ id: "submit", label: "선택 제출", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true }],
    selection: { min: 1, max: 1 },
    comment: { mode: "optional" as const, label: "결정 사유", placeholder: null, maxLength: 2_000 },
    approvedScope: ["operator_decision.resolve"],
    forbiddenScope: [],
    humanReview: {
      schemaVersion: "human-review-v1" as const,
      decisionSubject: "자동 복구가 막힌 미션을 재계획할지 결정",
      evidence: [{ label: "실패 근거", href: "/", location: "테스트", description: null }],
      interpretation: "자동 복구 경로가 없어 오너의 재계획이 필요합니다.",
      impact: {
        ifApproved: "오너에게 [PLAN] 이슈가 만들어집니다.",
        ifRejected: "미션이 계속 대기합니다.",
        ifWrong: "불필요한 재계획이 진행될 수 있습니다.",
      },
      unresolvedFacts: [],
      questions: ["재계획할까요?"],
      recommendedNextStep: "재계획을 선택합니다.",
      requiredReviewer: "human-operator",
    },
  };
}

describeDb("operator decision direct replan-mission", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("direct-replan-mission-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });
  beforeEach(() => heartbeatWakeup.mockClear());

  async function seedWorld(missionStatus = "active"): Promise<World> {
    const w: World = { companyId: randomUUID(), ownerAgentId: randomUUID(), missionId: randomUUID(), ownerActionIssueId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "Direct replan", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.ownerAgentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.ownerAgentId,
      title: "Replan me", status: "active" });
    await db.insert(issues).values({ id: w.ownerActionIssueId, companyId: w.companyId, missionId: w.missionId,
      title: "[Owner Action] blocked", status: "blocked", assigneeAgentId: w.ownerAgentId,
      originKind: "mission_main_executor_unblock" });
    if (missionStatus !== "active") {
      await db.update(missions).set({ status: missionStatus, completedAt: new Date() }).where(eq(missions.id, w.missionId));
    }
    return w;
  }

  async function insertCard(w: World, requestKey: string) {
    const id = randomUUID();
    await db.insert(operatorDecisions).values({
      id, companyId: w.companyId, requestKey, requestHash: randomUUID(), status: "pending", priority: "high",
      interactionType: "single_select", title: "복구 방향 결정", description: "재계획을 선택하면 [PLAN] 이 만들어져야 합니다.",
      sourceType: "mission_owner_human_input", sourceId: randomUUID(),
      sourceContext: {
        missionId: w.missionId, workflowId: null, workflowRunId: null, artifactRefs: [],
        targetSnapshot: { issueId: w.ownerActionIssueId, issueStatus: "blocked" },
      },
      issueId: w.ownerActionIssueId, definition: definition(), continuationMode: "issue_current_assignee",
    });
    return id;
  }

  function resolveWith(cardId: string, optionId: string, comment: string | null = "운영자 결정") {
    return operatorDecisionWriteService(db).resolve(cardId, {
      actionId: "submit", selectedOptionIds: [optionId], comment,
    }, "board-user");
  }

  async function planIssues(w: World) {
    return db.select().from(issues).where(and(eq(issues.missionId, w.missionId),
      eq(issues.originKind, "mission_main_executor_plan")));
  }

  async function markers(w: World, cardId: string) {
    return db.select().from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, w.companyId),
      eq(workflowTransitionEvents.idempotencyKey, buildOwnerReplanAppliedIdempotencyKey(w.missionId, cardId))));
  }

  it("materializes the owner [PLAN] issue and applied marker in the resolve transaction, then wakes the owner", async () => {
    const w = await seedWorld();
    const cardId = await insertCard(w, "replan-card");
    const resolved = await resolveWith(cardId, "replan-mission");
    expect(resolved.applied).toBe(true);
    expect(resolved.continuation).toBeNull();

    const plans = await planIssues(w);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ title: "[PLAN] Replan me", status: "todo", assigneeAgentId: w.ownerAgentId,
      originId: w.ownerActionIssueId, priority: "medium" });
    const marker = await markers(w, cardId);
    expect(marker).toHaveLength(1);
    expect(marker[0]!.payload).toMatchObject({ planningIssueId: plans[0]!.id, decisionEventId: cardId });
    expect(await db.select().from(operatorDecisionContinuations)
      .where(eq(operatorDecisionContinuations.operatorDecisionId, cardId))).toHaveLength(0);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, w.companyId),
      eq(activityLog.action, "mission.owner_replan_applied")))).toHaveLength(1);
    expect(plans[0]!.description).toContain(`## Owner replan instruction (operator decision ${cardId})`);
    expect(plans[0]!.description).toContain("> 운영자 결정");

    expect(heartbeatWakeup).toHaveBeenCalledTimes(1);
    expect(heartbeatWakeup).toHaveBeenCalledWith(w.ownerAgentId, expect.objectContaining({
      reason: "mission_owner_planning_issue_created",
      idempotencyKey: `mission-owner-replan-wakeup:${w.missionId}:${plans[0]!.id}`,
      contextSnapshot: expect.objectContaining({ forceFreshSession: true, missionId: w.missionId,
        planningIssueId: plans[0]!.id, replanOperatorDecisionId: cardId }),
    }));
    const wakeContext = (heartbeatWakeup.mock.calls[0] as unknown[])[1] as { contextSnapshot: Record<string, unknown> };
    expect(wakeContext.contextSnapshot.operatorDecisionId).toBeUndefined();
    expect(wakeContext.contextSnapshot.wakeCommentId).toBeUndefined();
  });

  it("keeps the [PLAN] description byte-identical when the resolved card carries no comment", async () => {
    const w = await seedWorld();
    const cardId = await insertCard(w, "replan-no-comment");
    await resolveWith(cardId, "replan-mission", null);
    const [plan] = await planIssues(w);
    const candidates = await listCompanyExecutionCandidates(db, w.companyId);
    expect(plan!.description).toBe(await buildRevisionMissionPlanningDescription(db, {
      companyId: w.companyId,
      missionId: w.missionId,
      title: "Replan me",
      description: null,
      runnableCandidates: candidates,
      runnableRosterLines: formatCandidateRosterLines(candidates, w.ownerAgentId),
      planTemplateCatalog: await missionPlanTemplateService(db).list(w.companyId, { includeDisabled: false }),
    }));
  });

  it("treats a replayed resolution as a no-op without a duplicate [PLAN] issue or wakeup", async () => {
    const w = await seedWorld();
    const cardId = await insertCard(w, "replan-replay");
    expect((await resolveWith(cardId, "replan-mission")).applied).toBe(true);
    expect((await resolveWith(cardId, "replan-mission")).applied).toBe(false);
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, w.missionId));
    expect((await resolveWith(cardId, "replan-mission")).applied).toBe(false);
    expect(await planIssues(w)).toHaveLength(1);
    expect(await markers(w, cardId)).toHaveLength(1);
    expect(heartbeatWakeup).toHaveBeenCalledTimes(1);
  });

  it("reuses an already-open owner [PLAN] issue instead of creating a duplicate", async () => {
    const w = await seedWorld();
    const existingId = randomUUID();
    await db.insert(issues).values({ id: existingId, companyId: w.companyId, missionId: w.missionId,
      title: "[PLAN] Replan me", status: "in_progress", assigneeAgentId: w.ownerAgentId,
      originKind: "mission_main_executor_plan" });
    const cardId = await insertCard(w, "replan-reuse");
    expect((await resolveWith(cardId, "replan-mission")).applied).toBe(true);
    const plans = await planIssues(w);
    expect(plans.map((plan) => plan.id)).toEqual([existingId]);
    expect((await markers(w, cardId))[0]!.payload).toMatchObject({ planningIssueId: existingId });
    expect(heartbeatWakeup).toHaveBeenCalledTimes(1);
    expect(heartbeatWakeup).toHaveBeenCalledWith(w.ownerAgentId, expect.objectContaining({
      idempotencyKey: `mission-owner-replan-wakeup:${w.missionId}:${existingId}`,
    }));
  });

  it("adds the owner instruction once as an issue comment when an open [PLAN] is reused", async () => {
    const w = await seedWorld();
    const existingId = randomUUID();
    await db.insert(issues).values({ id: existingId, companyId: w.companyId, missionId: w.missionId,
      title: "[PLAN] Replan me", status: "in_progress", assigneeAgentId: w.ownerAgentId,
      originKind: "mission_main_executor_plan" });
    const cardId = await insertCard(w, "replan-reuse-comment");
    expect((await resolveWith(cardId, "replan-mission")).applied).toBe(true);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, existingId));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ companyId: w.companyId, authorUserId: "board-user", authorAgentId: null });
    expect(comments[0]!.body).toContain(`## Owner replan instruction (operator decision ${cardId})`);
    expect(comments[0]!.body).toContain("> 운영자 결정");
    expect(heartbeatWakeup).toHaveBeenCalledWith(w.ownerAgentId, expect.objectContaining({
      idempotencyKey: `mission-owner-replan-wakeup:${w.missionId}:${existingId}`,
      contextSnapshot: expect.objectContaining({ replanOperatorDecisionId: cardId,
        wakeCommentId: comments[0]!.id }),
    }));
    expect((await resolveWith(cardId, "replan-mission")).applied).toBe(false);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, existingId))).toHaveLength(1);
  });

  it("lets a concurrent non-replan resolution win without materializing [PLAN] or waking the owner", async () => {
    const w = await seedWorld();
    const cardId = await insertCard(w, "replan-race");
    let markFenceAcquired!: () => void;
    let releaseFence!: () => void;
    let blockerPid = 0;
    const fenceAcquired = new Promise<void>((resolve) => { markFenceAcquired = resolve; });
    const fenceRelease = new Promise<void>((resolve) => { releaseFence = resolve; });
    const blocker = db.transaction(async (tx) => {
      const backend = await tx.execute(sql`select pg_backend_pid() as pid`) as unknown as Array<{ pid: number }>;
      blockerPid = Number(backend[0]?.pid ?? 0);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`mission-terminal-fence:${w.companyId}:${w.missionId}`}, 0))`);
      markFenceAcquired();
      await fenceRelease;
    });
    await fenceAcquired;

    const losingReplan = resolveWith(cardId, "replan-mission");
    let replanBlockedOnFence = false;
    let winnerCommitted = false;
    let winningPromise;
    try {
      for (let attempt = 0; attempt < 200 && !replanBlockedOnFence; attempt++) {
        const rows = await db.execute(sql`select pid from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'
            and ${blockerPid} = any(pg_blocking_pids(pid)) and position('pg_advisory_xact_lock' in query) > 0`);
        replanBlockedOnFence = rows.length > 0;
        if (!replanBlockedOnFence) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(replanBlockedOnFence).toBe(true);
      winningPromise = resolveWith(cardId, "retry-revised-input").then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error) => ({ status: "rejected" as const, error }),
      );
      for (let attempt = 0; attempt < 80 && !winnerCommitted; attempt++) {
        const [row] = await db.select({ status: operatorDecisions.status }).from(operatorDecisions)
          .where(eq(operatorDecisions.id, cardId));
        winnerCommitted = row?.status === "resolved";
        if (!winnerCommitted) await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      releaseFence();
      await blocker;
    }
    const winningOutcome = await winningPromise;
    if (winningOutcome.status === "rejected") throw winningOutcome.error;
    expect(winnerCommitted).toBe(true);
    expect(winningOutcome.value.applied).toBe(true);
    expect((await losingReplan).applied).toBe(false);

    const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, cardId));
    expect(card!.result?.selectedOptionIds).toEqual(["retry-revised-input"]);
    expect(await planIssues(w)).toHaveLength(0);
    expect(await markers(w, cardId)).toHaveLength(0);
    expect(heartbeatWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, w.companyId),
      eq(activityLog.action, "mission.owner_replan_applied")))).toHaveLength(0);
  });

  it.each(["cancelled", "completed"])("rejects replan on an already %s mission with HTTP 409", async (status) => {
    const w = await seedWorld(status);
    const cardId = await insertCard(w, `replan-terminal-${status}`);
    await expect(resolveWith(cardId, "replan-mission")).rejects.toMatchObject({
      status: 409, details: expect.objectContaining({ code: "mission_already_terminal" }),
    });
    const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, cardId));
    expect(card).toMatchObject({ status: "pending" });
    expect(await planIssues(w)).toHaveLength(0);
    expect(heartbeatWakeup).not.toHaveBeenCalled();
  });
});
