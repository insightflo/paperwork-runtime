// server/src/__tests__/mission-runtime-busy-reaper-process-lost.test.ts
//
// [STUCK-RESERVATION-AND-RUNTIME Stage 2] 하트비트 런이 어댑터 시작 전 process_lost 로 종료된
// 사고(B — 65f950c1)의 재현: status='failed', error_code='process_lost', process_pid NULL,
// executor_owner_released_at 설정, settled_at NULL. 이 run 을 last_run_id 로 붙잡은 busy
// mission runtime 은 (a) 미정산 run 이 backing 이라 회수되지 않고, (b) 정산은 runtime 이
// busy 라 불가능하며, (c) queued 리뷰 wakeup 은 lifecycle-in-flight run 이 같은 미션을
// 점유해 승격되지 않는다 — 삼방 교착.
//
// 회수기가 이 run 을 backing 에서 제외하면: runtime 회수 → 정산 확정 → queued wakeup 승격.
// 각 테스트는 고유 company/mission 세계를 쓰고 단언은 ctx 스코프로만 한다(정산·동기화가
// 쓰는 부수 테이블이 많아 cross-test 행 삭제 정리는 FK 연쇄를 만든다).
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issues,
  missionAgentRuntimes,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
  type EmbeddedPostgresTestDatabase,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { sharedActiveRunExecutions } from "../services/heartbeat-execution-state.js";
import { runningProcesses } from "@paperwork/adapter-utils/server-utils";
import { recoverTerminalUnsettledRuns } from "../services/heartbeat-finalization/recovery.js";
import { reapStaleBusyMissionRuntimes } from "../services/missions/mission-runtime-manager.js";
import {
  promoteQueuedWakeupRequestsForAgent,
  type HeartbeatFollowupQueueDeps,
} from "../services/heartbeat-followup-queue.js";
import {
  promoteQueuedWakeupRequest,
  type HeartbeatFollowupPromotionDeps,
} from "../services/heartbeat-followup-promotion.js";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip process_lost busy-reaper tests: ${support.reason ?? "unsupported host"}`);

describeEP("mission runtime busy reaper frees a pre-start process_lost last run", () => {
  let db!: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-busy-reaper-plost-");
    db = createDb(tempDb.connectionString);
    await db.insert(instanceSettings).values({
      singletonKey: "default", general: {}, experimental: { enableHeartbeatFinalizationV1: true },
    } as never);
  }, 60_000);

  afterEach(async () => {
    // 프로세스 내 실행 상태만 정리한다(테스트 간 누출 금지). DB 행은 company 스코프 격리.
    sharedActiveRunExecutions(db).clear();
    for (const id of [...runningProcesses.keys()]) runningProcesses.delete(id);
  });

  afterAll(async () => {
    await db.$client?.end();
    await tempDb?.cleanup();
  }, 60_000);

  const graceMs = 5 * 60 * 1000;
  const now = new Date("2026-12-23T10:30:00.000Z");
  const staleUpdated = new Date(now.getTime() - graceMs - 60_000);

  async function seed(opts?: {
    /** run 의 owner 해제 시점. null 이면 미해제(면제 조건 깨기 — fail-closed 음성 케이스). */
    executorOwnerReleasedAt?: Date | null;
    /** run 상태/오류 코드 변형(취소 run 등 음성 케이스). */
    status?: string;
    errorCode?: string | null;
    /** runtime updated_at (grace 내 freshness 음성 케이스). */
    runtimeUpdatedAt?: Date;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const missionId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const produceStepRunId = randomUUID();
    const produceIssueId = randomUUID();
    const reviewIssueId = randomUUID();
    const runId = randomUUID();
    const runtimeId = randomUUID();
    const reviewWakeId = randomUUID();
    const stale = new Date(now.getTime() - 10 * 60_000);

    await db.insert(companies).values({ id: companyId, name: `PL${companyId.slice(0, 8)}`, status: "active",
      issuePrefix: `PL${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "tech-scout", status: "active",
      adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId,
      title: "process-lost mission", status: "active" });
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId,
      name: "process-lost workflow", stepsJson: [{ id: "produce" }] });
    await db.insert(workflowRuns).values({ id: workflowRunId, workflowId, companyId, missionId,
      status: "running", triggeredBy: "test", dispatchAuthorityVersion: 1 });
    await db.insert(issues).values([
      { id: produceIssueId, companyId, missionId, title: "Produce", status: "in_progress",
        originKind: "workflow_execution", originRunId: workflowRunId },
      { id: reviewIssueId, companyId, missionId, title: "Review", status: "todo", assigneeAgentId: agentId },
    ]);
    await db.insert(workflowStepRuns).values({ id: produceStepRunId, workflowRunId, stepId: "produce",
      issueId: produceIssueId, status: "running", executionGeneration: 0, retryCount: 0, iterationIndex: 0, metadata: {} });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, issueId: produceIssueId, invocationSource: "assignment",
      status: opts?.status ?? "failed", errorCode: opts?.errorCode === undefined ? "process_lost" : opts.errorCode,
      error: "Process lost -- server may have restarted", startedAt: stale, finishedAt: stale, updatedAt: stale,
      workflowStepRunId: produceStepRunId, workflowExecutionGeneration: 0, executionScopeKind: "workflow_step",
      executionEpoch: 0, executionToken: randomUUID(), executorOwnerId: "reaper-test-owner",
      terminalOutcome: "failed", terminalDecisionSource: "process_liveness",
      finalizationVersion: 1, settledAt: null, processPid: null,
      executorOwnerReleasedAt: opts?.executorOwnerReleasedAt === undefined ? stale : opts.executorOwnerReleasedAt,
      contextSnapshot: { companyId, missionId, workflowRunId },
    } as never);
    await db.insert(missionAgentRuntimes).values({
      id: runtimeId, companyId, missionId, agentId, adapterType: "process",
      runtimeKey: `plost:${missionId}:${agentId}`, status: "busy", currentIssueId: produceIssueId,
      workspaceKey: "default", lastRunId: runId, lastRunStatus: "failed", startedAt: stale,
      updatedAt: opts?.runtimeUpdatedAt ?? staleUpdated,
    });
    // 사고의 세 번째 갈래: 같은 미션의 queued 리뷰 wakeup. lifecycle-in-flight run 이
    // 미션을 점유하는 동안 승격이 막혀 있어야 한다(settlement 이후에야 풀린다).
    await db.insert(agentWakeupRequests).values({
      id: reviewWakeId, companyId, agentId, missionId, source: "automation", reason: "mission_review_due",
      status: "queued", runId: null, issueId: reviewIssueId, requestedByActorType: "system",
      requestedAt: stale, payload: {},
    });
    return { companyId, agentId, missionId, workflowRunId, runId, runtimeId, reviewWakeId, reviewIssueId };
  }

  function makeFollowupDeps(): HeartbeatFollowupQueueDeps {
    const promotionDeps: HeartbeatFollowupPromotionDeps = {
      deferredWakeContextKey: "deferredWakeContext",
      issueRunStartStatuses: ["backlog", "todo", "in_progress", "blocked"],
      enrichWakeContextSnapshot,
      resolveSessionBeforeForWakeup: async () => null,
    };
    return {
      db,
      deferredWakeContextKey: "deferredWakeContext",
      promotedRejectIssueStatuses: new Set(["done", "cancelled"]),
      enrichWakeContextSnapshot,
      isWorkflowStepResumeWake,
      getInvocationBlock: async () => null,
      promote: (tx, input) => promoteQueuedWakeupRequest(promotionDeps, tx, input),
    };
  }

  it("reaps the runtime, settles the run, then promotes the queued review wakeup", async () => {
    const ctx = await seed();
    // [RED 지점 1] 현재 코드: null pid 는 provably-dead 가 아니라 run 이 backing → 회수 불가.
    const reaped = await reapStaleBusyMissionRuntimes(db, { now, graceMs });
    expect(reaped.reaped.map((row) => row.runtimeId)).toContain(ctx.runtimeId);
    const [runtime] = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.id, ctx.runtimeId));
    expect(runtime?.status).toBe("idle");

    // [RED 지점 2] runtime busy 시 정산 불가 → 회수 후에는 정산이 확정된다.
    const processed = await recoverTerminalUnsettledRuns(db, now, 0);
    expect(processed).toBeGreaterThanOrEqual(1);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, ctx.runId));
    expect(run?.settledAt).not.toBeNull();

    // [RED 지점 3] 정산까지 끝나야 미션 점유가 풀리고 queued 리뷰 wakeup 이 승격된다.
    const agent = (await db.select().from(agents).where(eq(agents.id, ctx.agentId)))[0]!;
    expect(agent).toBeTruthy();
    const deps = makeFollowupDeps();
    const promoted = await promoteQueuedWakeupRequestsForAgent(deps, agent, 5);
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.issueId).toBe(ctx.reviewIssueId);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, ctx.reviewWakeId));
    expect(wake?.runId).toBe(promoted[0]!.id);
    expect(wake?.status).toBe("queued");
    const [queuedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, promoted[0]!.id));
    expect(queuedRun?.status).toBe("queued");
    expect(queuedRun?.issueId).toBe(ctx.reviewIssueId);
  }, 120_000);

  it("does not reap when the executor owner capability is not released", async () => {
    const ctx = await seed({ executorOwnerReleasedAt: null });
    const summary = await reapStaleBusyMissionRuntimes(db, { now, graceMs });
    expect(summary.reaped.map((row) => row.runtimeId)).not.toContain(ctx.runtimeId);
    const [runtime] = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.id, ctx.runtimeId));
    expect(runtime?.status).toBe("busy");
  });

  it("does not reap within the grace window (dispatch-prep protection)", async () => {
    const ctx = await seed({ runtimeUpdatedAt: new Date(now.getTime() - 30_000) });
    const summary = await reapStaleBusyMissionRuntimes(db, { now, graceMs });
    expect(summary.reaped.map((row) => row.runtimeId)).not.toContain(ctx.runtimeId);
    const [runtime] = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.id, ctx.runtimeId));
    expect(runtime?.status).toBe("busy");
  });

  it("does not reap when another run of the same issue is active", async () => {
    const ctx = await seed();
    await db.insert(heartbeatRuns).values({
      companyId: ctx.companyId, agentId: ctx.agentId, issueId: ctx.reviewIssueId,
      status: "running", startedAt: now, updatedAt: now,
    });
    const summary = await reapStaleBusyMissionRuntimes(db, { now, graceMs });
    expect(summary.reaped.map((row) => row.runtimeId)).not.toContain(ctx.runtimeId);
    const [runtime] = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.id, ctx.runtimeId));
    expect(runtime?.status).toBe("busy");
  });

  it("does not reap a cancelled last run (owner release alone is not proof)", async () => {
    const ctx = await seed({ status: "cancelled", errorCode: "cancelled" });
    const summary = await reapStaleBusyMissionRuntimes(db, { now, graceMs });
    expect(summary.reaped.map((row) => row.runtimeId)).not.toContain(ctx.runtimeId);
    const [runtime] = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.id, ctx.runtimeId));
    expect(runtime?.status).toBe("busy");
  });

  it("does not reap a process_lost run that is still executing in memory (active execution set)", async () => {
    const ctx = await seed();
    sharedActiveRunExecutions(db).add(ctx.runId);
    try {
      const summary = await reapStaleBusyMissionRuntimes(db, { now, graceMs });
      expect(summary.reaped.map((row) => row.runtimeId)).not.toContain(ctx.runtimeId);
      const [runtime] = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.id, ctx.runtimeId));
      expect(runtime?.status).toBe("busy");
    } finally {
      sharedActiveRunExecutions(db).delete(ctx.runId);
    }
  });

  it("does not reap a process_lost run that still owns a tracked child process", async () => {
    const ctx = await seed();
    runningProcesses.set(ctx.runId, {
      child: { exitCode: null, signalCode: null } as never,
      graceSec: 1,
    });
    try {
      const summary = await reapStaleBusyMissionRuntimes(db, { now, graceMs });
      expect(summary.reaped.map((row) => row.runtimeId)).not.toContain(ctx.runtimeId);
      const [runtime] = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.id, ctx.runtimeId));
      expect(runtime?.status).toBe("busy");
    } finally {
      runningProcesses.delete(ctx.runId);
    }
  });
});
