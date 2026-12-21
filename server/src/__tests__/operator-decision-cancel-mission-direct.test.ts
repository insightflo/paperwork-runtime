import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  issues,
  missions,
  operatorDecisionContinuations,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { claimPlainWorkflowStart } from "../services/workflow/plain-start-claim.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type World = {
  companyId: string;
  ownerAgentId: string;
  missionId: string;
  workflowId: string;
  workflowRunId: string;
  sourceIssueId: string;
  anchorIssueId: string;
};

function humanReview() {
  return {
    schemaVersion: "human-review-v1" as const,
    decisionSubject: "죽은 복구 대상 때문에 미션을 취소할지 결정",
    evidence: [{ label: "실패 근거", href: "/", location: "테스트", description: null }],
    interpretation: "오너가 실행할 수 없는 상태이므로 추가 복구를 중단해야 합니다.",
    impact: {
      ifApproved: "미션이 종결되고 추가 실행이 중단됩니다.",
      ifRejected: "미션이 계속 복구를 시도할 수 있습니다.",
      ifWrong: "필요한 미션을 종결할 수 있습니다.",
    },
    unresolvedFacts: [],
    questions: ["미션을 취소할까요?"],
    recommendedNextStep: "미션 취소를 선택합니다.",
    requiredReviewer: "human-operator",
  };
}

function definition() {
  return {
    options: [
      { id: "replan-mission", label: "재계획", description: null, facts: [], evidenceRefs: [] },
      { id: "cancel-mission", label: "미션 취소", description: null, facts: [], evidenceRefs: [] },
      { id: "keep-monitoring", label: "계속 관찰", description: null, facts: [], evidenceRefs: [] },
    ],
    actions: [{ id: "submit", label: "선택 제출", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true }],
    selection: { min: 1, max: 1 },
    comment: { mode: "optional" as const, label: "결정 사유", placeholder: null, maxLength: 2_000 },
    approvedScope: [],
    forbiddenScope: [],
    humanReview: humanReview(),
  };
}

describeDb("operator decision direct cancel-mission", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("direct-cancel-mission-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function seedWorld(): Promise<World> {
    const w: World = {
      companyId: randomUUID(), ownerAgentId: randomUUID(), missionId: randomUUID(),
      workflowId: randomUUID(), workflowRunId: randomUUID(),
      sourceIssueId: randomUUID(), anchorIssueId: randomUUID(),
    };
    await db.insert(companies).values({ id: w.companyId, name: "Direct cancel", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.ownerAgentId, companyId: w.companyId, name: "Dead owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.ownerAgentId,
      title: "Cancel me", status: "active" });
    await db.insert(workflowDefinitions).values({ id: w.workflowId, companyId: w.companyId,
      name: "Mission workflow", stepsJson: [] });
    await db.insert(workflowRuns).values({ id: w.workflowRunId, workflowId: w.workflowId, companyId: w.companyId,
      missionId: w.missionId, status: "running", triggeredBy: "test", startedAt: new Date() });
    await db.insert(issues).values([
      { id: w.sourceIssueId, companyId: w.companyId, missionId: w.missionId, title: "Dead source", status: "blocked" },
      { id: w.anchorIssueId, companyId: w.companyId, missionId: w.missionId, title: "Owner oversight", status: "blocked",
        assigneeAgentId: w.ownerAgentId, originKind: "mission_main_executor_oversight" },
    ]);
    await db.insert(workflowStepRuns).values({ workflowRunId: w.workflowRunId, stepId: "collect", status: "running",
      issueId: w.sourceIssueId, startedAt: new Date() });
    return w;
  }

  async function insertCard(w: World, requestKey: string, targetIssueId: string) {
    const id = randomUUID();
    await db.insert(operatorDecisions).values({
      id,
      companyId: w.companyId,
      requestKey,
      requestHash: randomUUID(),
      status: "pending",
      priority: "high",
      interactionType: "single_select",
      title: "복구 방향 결정",
      description: "취소를 선택하면 미션이 직접 종결되어야 합니다.",
      sourceType: "mission_owner_human_input",
      sourceId: randomUUID(),
      sourceContext: {
        missionId: w.missionId,
        workflowId: w.workflowId,
        workflowRunId: w.workflowRunId,
        artifactRefs: [],
        targetSnapshot: { issueId: targetIssueId, issueStatus: "blocked", workflowRunId: w.workflowRunId },
      },
      issueId: w.anchorIssueId,
      definition: definition(),
      continuationMode: "issue_current_assignee",
    });
    return id;
  }

  async function resolveCancel(cardId: string) {
    return operatorDecisionWriteService(db).resolve(cardId, {
      actionId: "submit",
      selectedOptionIds: ["cancel-mission"],
      comment: "죽은 대상이라 직접 종결합니다.",
    }, "board-user");
  }

  it("cancels the mission without an owner wakeup or pending continuation", async () => {
    const w = await seedWorld();
    const cardId = await insertCard(w, "cancel-card", w.anchorIssueId);
    const resolved = await resolveCancel(cardId);
    expect(resolved.applied).toBe(true);
    expect(resolved.continuation).toBeNull();

    const [mission] = await db.select().from(missions).where(eq(missions.id, w.missionId));
    expect(mission).toMatchObject({ status: "cancelled" });
    expect(mission!.completedAt).not.toBeNull();
    const continuations = await db.select().from(operatorDecisionContinuations)
      .where(eq(operatorDecisionContinuations.operatorDecisionId, cardId));
    expect(continuations).toHaveLength(0);
    const wakeups = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, w.companyId));
    expect(wakeups).toHaveLength(0);

    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, w.workflowRunId));
    expect(run).toMatchObject({ status: "cancelled" });
    const missionIssues = await db.select().from(issues).where(eq(issues.missionId, w.missionId));
    expect(missionIssues.every((issue) => issue.status === "cancelled")).toBe(true);
    const steps = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, w.workflowRunId));
    expect(steps[0]!.status).not.toBe("running");
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, w.companyId),
      eq(activityLog.action, "mission.cancelled")))).toHaveLength(1);
  });

  it("does not allow a new workflow step run to start after cancellation", async () => {
    const w = await seedWorld();
    const cardId = await insertCard(w, "cancel-before-start", w.anchorIssueId);
    expect((await resolveCancel(cardId)).applied).toBe(true);
    const freshRunId = randomUUID();
    await db.insert(workflowRuns).values({ id: freshRunId, workflowId: w.workflowId, companyId: w.companyId,
      missionId: w.missionId, status: "pending", triggeredBy: "test" });
    expect(await claimPlainWorkflowStart(db, freshRunId, {} as never)).toBe("ineligible");
    const [freshRun] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, freshRunId));
    expect(freshRun).toMatchObject({ status: "pending", startedAt: null });
    const freshSteps = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, freshRunId));
    expect(freshSteps).toHaveLength(0);
  });

  it("withdraws pending mission human cards instead of reviving a cancelled-card wait", async () => {
    const w = await seedWorld();
    const cancelCardId = await insertCard(w, "cancel-card", w.anchorIssueId);
    const otherCardId = await insertCard(w, "other-human-card", w.sourceIssueId);
    expect((await resolveCancel(cancelCardId)).applied).toBe(true);
    const rows = await db.select().from(operatorDecisions).where(inArray(operatorDecisions.id, [cancelCardId, otherCardId]));
    expect(rows.find((row) => row.id === cancelCardId)).toMatchObject({ status: "resolved" });
    expect(rows.find((row) => row.id === otherCardId)).toMatchObject({ status: "cancelled" });
    expect(rows.find((row) => row.id === otherCardId)!.cancelledAt).not.toBeNull();
    const pending = await db.select().from(operatorDecisions).where(and(eq(operatorDecisions.companyId, w.companyId),
      eq(operatorDecisions.status, "pending")));
    expect(pending).toHaveLength(0);
    const cancelAudits = await db.select().from(activityLog).where(and(eq(activityLog.companyId, w.companyId),
      eq(activityLog.action, "operator_decision.cancelled"), eq(activityLog.entityId, otherCardId)));
    expect(cancelAudits).toHaveLength(1);
  });

  it("lets a concurrent non-cancel resolution win without cancelling mission execution", async () => {
    const w = await seedWorld();
    const cardId = await insertCard(w, "raced-cancel-card", w.anchorIssueId);
    let markFenceAcquired!: () => void;
    let releaseFence!: () => void;
    let blockerPid = 0;
    const fenceAcquired = new Promise<void>((resolve) => { markFenceAcquired = resolve; });
    const fenceRelease = new Promise<void>((resolve) => { releaseFence = resolve; });
    const blocker = db.transaction(async (tx) => {
      const backend = await tx.execute(sql`select pg_backend_pid() as pid`) as unknown as Array<{ pid: number }>;
      blockerPid = Number(backend[0]?.pid ?? 0);
      const fenceKey = `mission-terminal-fence:${w.companyId}:${w.missionId}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${fenceKey}, 0))`);
      markFenceAcquired();
      await fenceRelease;
    });
    await fenceAcquired;

    const losingCancel = resolveCancel(cardId);
    let cancelBlockedOnFence = false;
    let winnerCommitted = false;
    let winningPromise;
    try {
      for (let attempt = 0; attempt < 200 && !cancelBlockedOnFence; attempt++) {
        const rows = await db.execute(sql`select pid from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'
            and ${blockerPid} = any(pg_blocking_pids(pid)) and position('pg_advisory_xact_lock' in query) > 0`);
        cancelBlockedOnFence = rows.length > 0;
        if (!cancelBlockedOnFence) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(cancelBlockedOnFence).toBe(true);
      winningPromise = operatorDecisionWriteService(db).resolve(cardId, {
        actionId: "submit",
        selectedOptionIds: ["keep-monitoring"],
        comment: "동시에 접수된 비취소 결정이 먼저 확정됩니다.",
      }, "board-user").then(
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
    expect((await losingCancel).applied).toBe(false);

    const [mission] = await db.select().from(missions).where(eq(missions.id, w.missionId));
    expect(mission).toMatchObject({ status: "active", completedAt: null });
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, w.workflowRunId));
    expect(run).toMatchObject({ status: "running" });
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, w.workflowRunId));
    expect(step).toMatchObject({ status: "running" });
    const missionIssues = await db.select().from(issues).where(eq(issues.missionId, w.missionId));
    expect(missionIssues.every((issue) => issue.status === "blocked")).toBe(true);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, w.companyId),
      eq(activityLog.action, "mission.cancelled")))).toHaveLength(0);
  });
});
