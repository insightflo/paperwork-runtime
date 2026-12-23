// [WAKE-STARVATION-1224 Stage B rework r2] 병합 큐 pass 계약 세 가지.
// 1) c5 opt-in refresh 유한성: pass 도중 생긴 run 을 같은 pass 에 더하지 않는다(기준 동작).
//    c5 opt-in off 는 기준처럼 DB 재읽기를 유지한다[guard]. tail 도 도달하고 pass 는 끝난다.
// 2) deferred owner wake 읽기 창: promoteTail(1) 증분 승격이 읽기 창(4×남은 슬롯)을 4행으로
//    줄이지 않게 창을 별도 인자로 전달한다 — 막힌 4개 뒤 claimable 5번째도 슬롯 2개면 도달.
// 3) wake 승격 예외 격리: 병합 순서로 wake 가 run 앞에 오므로 승격이 던지면 뒤 run 이 전부
//    막힌다(기준은 run 을 먼저 시도). wake별 catch + 구조화 경고 + pass 나머지 실행 후 첫 오류
//    재던짐. QaCorrectionRootOwnerRequired 는 의도적 제어 신호라 기준처럼 즉시 전파한다.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { activityLog, agents, agentWakeupRequests, companies, heartbeatRuns, issues, missions, type Db } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { promoteQueuedWakeupRequest as runWakePromotion, type HeartbeatFollowupPromotionDeps } from "../services/heartbeat-followup-promotion.js";
import { promoteStoredDeferredWakes } from "../services/heartbeat-stored-recovery-admission.js";
import type { HeartbeatFollowupQueueDeps } from "../services/heartbeat-followup-queue.js";
import { createHeartbeatQueueClaim } from "../services/heartbeat-queue-claim.js";
import { claimAvailableHeartbeatRuns, type MergedQueueRunCandidate, type QueueClaims } from "../services/heartbeat-recovery-guard.js";
import { QaCorrectionRootOwnerRequired } from "../services/issue-assignment-wakeup.js";
import type { QaFileOwnerRuntime } from "../services/workflow/control-flow/qa-remediation-runtime.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

// 통합 시험은 클레임 가드만 모듈 경계에서 대체한다: 병합 walk·사전 클레임 게이트·deferred
// owner 승격·교정 wake 전달 분기는 실제 코드다.
const { claimGuardMock } = vi.hoisted(() => ({ claimGuardMock: vi.fn() }));
vi.mock("../services/heartbeat-recovery-guard.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/heartbeat-recovery-guard.js")>(),
  claimQueuedRunWithRecoveryGuard: claimGuardMock,
}));

type RunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;
const DEFERRED_CONTEXT_KEY = "_paperclipWakeContext"; // heartbeat.ts DEFERRED_WAKE_CONTEXT_KEY 값
const minutesAgo = (min: number) => new Date(Date.now() - min * 60_000);

let db!: Db;
let opened!: Awaited<ReturnType<typeof terminalDatabase>>;
const claims: string[] = [];

beforeAll(async () => { opened = await terminalDatabase(); db = opened.db; }, 60_000);

const claimAll = async (_deps: unknown, run: RunRow) => {
  claims.push(run.id);
  await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued")));
  return { kind: "claimed", run };
};

beforeEach(() => {
  claimGuardMock.mockReset();
  claimGuardMock.mockImplementation(claimAll);
  globalUsageLimitGate.clear();
  claims.length = 0;
});

afterEach(async () => {
  await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
  await db.delete(heartbeatRuns);
  await db.delete(agentWakeupRequests);
  await db.delete(activityLog);
  await db.delete(issues);
  await db.delete(missions);
  await db.delete(agents);
  await db.delete(companies);
}, 60_000);

afterAll(async () => { await opened?.close(); });

async function seedAgent(input: { maxConcurrentRuns?: number } = {}) {
  const companyId = randomUUID(), agentId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: "Rework r2 co",
    issuePrefix: `R2${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  const [agent] = await db.insert(agents).values({
    id: agentId, companyId, name: "Rework r2 runner", role: "engineer", status: "active",
    adapterType: "process", adapterConfig: {},
    runtimeConfig: { heartbeat: { maxConcurrentRuns: input.maxConcurrentRuns ?? 1 } }, permissions: {},
  }).returning();
  return { companyId, agentId, agent: agent! };
}

async function seedMissionIssue(companyId: string, agentId: string) {
  const missionId = randomUUID(), issueId = randomUUID();
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Rework r2 mission", status: "active" });
  await db.insert(issues).values({ id: issueId, companyId, missionId, title: "Rework r2 issue", status: "todo", assigneeAgentId: agentId });
  return { missionId, issueId };
}

async function insertHeartbeatRun(companyId: string, agentId: string, input: { missionId: string; issueId: string; createdAt: Date; status: string }) {
  const id = randomUUID();
  await db.insert(heartbeatRuns).values({
    id, companyId, agentId, issueId: input.issueId, invocationSource: "assignment", triggerDetail: "system",
    status: input.status, wakeupRequestId: null, retryOfRunId: null,
    contextSnapshot: { issueId: input.issueId, missionId: input.missionId },
    createdAt: input.createdAt, updatedAt: input.createdAt,
  });
  return id;
}

/** deferred owner wake: status=deferred_issue_execution, runId 없음, 문맥은 payload 의
 *  DEFERRED_WAKE_CONTEXT_KEY 아래(heartbeat-enqueue-wakeup 저장 형태). */
async function insertDeferredOwnerWake(companyId: string, agentId: string, input: { missionId: string; issueId: string; requestedAt: Date }) {
  const id = randomUUID(), context = { issueId: input.issueId, missionId: input.missionId };
  await db.insert(agentWakeupRequests).values({
    id, companyId, agentId, source: "automation", triggerDetail: "system", reason: "issue_execution_deferred",
    payload: { ...context, [DEFERRED_CONTEXT_KEY]: context },
    status: "deferred_issue_execution", requestKind: "issue_execution_deferred",
    issueId: input.issueId, missionId: input.missionId, requestedByActorType: "system", requestedAt: input.requestedAt,
  });
  return id;
}

/** 저장된 QA 교정 wake: payload.qaCorrectionFollowup ref + 정확한 idempotencyKey(qa-correction-wake:<requestId>)
 *  를 갖춰야 promoteQueuedWakeupRequest 가 교정 전달 분기(deliverCorrection)로 들어간다. */
async function insertCorrectionWake(companyId: string, agentId: string, input: { missionId: string; issueId: string; requestedAt: Date }) {
  const requestId = randomUUID(), workflowRunId = randomUUID(), id = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id, companyId, agentId, source: "automation", triggerDetail: "system", reason: "qa_correction_followup",
    idempotencyKey: `qa-correction-wake:${requestId}`,
    payload: { qaCorrectionFollowup: { companyId, workflowRunId, appliedEventId: randomUUID(), requestId } },
    status: "queued", requestKind: "qa_correction_followup", issueId: input.issueId, missionId: input.missionId,
    workflowRunId, requestedByActorType: "system", requestedAt: input.requestedAt,
  });
  return id;
}

function makeQueueClaim(agent: AgentRow, options: {
  c5QueueOptIn?: boolean;
  deliverCorrection?: HeartbeatFollowupQueueDeps["deliverCorrection"];
  onExecute?: (runId: string) => void;
} = {}) {
  const promotionDeps: HeartbeatFollowupPromotionDeps = {
    deferredWakeContextKey: DEFERRED_CONTEXT_KEY, issueRunStartStatuses: ["backlog", "todo", "in_progress", "blocked"],
    enrichWakeContextSnapshot, resolveSessionBeforeForWakeup: async () => null,
  };
  const followupQueueDeps: HeartbeatFollowupQueueDeps = {
    db, deferredWakeContextKey: DEFERRED_CONTEXT_KEY, promotedRejectIssueStatuses: new Set(["done", "cancelled"]),
    enrichWakeContextSnapshot, isWorkflowStepResumeWake, getInvocationBlock: async () => null,
    promote: (tx, input) => runWakePromotion(promotionDeps, tx, input),
    promoteDeferredOwner: (owner, limit, readWindow) => promoteStoredDeferredWakes(db, promotionDeps, owner, limit, isWorkflowStepResumeWake, readWindow),
    ...(options.deliverCorrection ? { deliverCorrection: options.deliverCorrection } : {}),
  };
  return createHeartbeatQueueClaim({
    db,
    c5OwnerRuntime: (options.c5QueueOptIn === false ? undefined : {}) as unknown as QaFileOwnerRuntime,
    getAgent: async () => agent, countRunningRunsForAgent: async () => 0, cancelRun: async () => {},
    setWakeupStatus: async () => {}, recordQueueTransitionEvent: async () => {},
    getExecuteRun: () => async (runId: string) => { options.onExecute?.(runId); },
    getResumeQueuedRuns: () => async () => {}, getDrainC5RootNotifications: () => async () => {},
    getFollowupQueueDeps: () => followupQueueDeps,
  });
}

const wakeRunId = async (wakeId: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)))[0]?.runId ?? null;
const runStatus = async (runId: string) => (await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]?.status ?? null;

/** [1]/[1 guard] 공통 시드: run1 클레임이 correction_rejected 로 끝나며 도중 새 run 을 만든다. */
async function seedRefreshScenario(maxConcurrentRuns: number) {
  const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns });
  const missionA = await seedMissionIssue(companyId, agentId);
  const missionB = await seedMissionIssue(companyId, agentId);
  const run1 = await insertHeartbeatRun(companyId, agentId, { ...missionA, createdAt: minutesAgo(30), status: "queued" });
  let midPassRun: string | null = null;
  claimGuardMock.mockImplementation(async (_deps: unknown, run: RunRow) => {
    if (run.id !== run1) return claimAll(_deps, run);
    claims.push(run.id);
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, run1), eq(heartbeatRuns.status, "queued")));
    midPassRun = await insertHeartbeatRun(companyId, agentId, { ...missionB, createdAt: new Date(), status: "queued" });
    return { kind: "correction_rejected" };
  });
  return { companyId, agentId, agent, run1, midPassRun: () => midPassRun! };
}

describe("merged heartbeat queue pass contracts (rework r2)", () => {
  it("[1] c5 on: a run created during the pass after correction_rejected is not claimed in that pass; the tail still runs and the pass ends", async () => {
    const { agentId, agent, midPassRun } = await seedRefreshScenario(1);
    const missionC = await seedMissionIssue(agent.companyId, agentId);
    const tailWake = await insertDeferredOwnerWake(agent.companyId, agentId, { ...missionC, requestedAt: minutesAgo(20) });
    const claimer = makeQueueClaim(agent);

    const pass1 = await claimer.startNextQueuedRunForAgent(agentId);

    expect(Array.isArray(pass1)).toBe(true);        // pass 끝난다(정지 없이 반환)
    expect(claims).not.toContain(midPassRun());     // pass 도중 생긴 run 은 이번 pass 에 클레임하지 않는다
    expect(await runStatus(midPassRun())).toBe("queued");
    const tailRun = await wakeRunId(tailWake);
    expect(tailRun).toBeTruthy();                   // refresh 후에도 tail 에 도달한다
    expect(claims).toContain(tailRun!);
    expect(pass1.map((run) => run.id)).toEqual([tailRun!]);

    await claimer.startNextQueuedRunForAgent(agentId); // 다음 pass 가 mid-pass run 을 가져간다
    expect(claims).toContain(midPassRun());
    expect(await runStatus(midPassRun())).toBe("running");
  }, 30_000);

  it("[1 guard] c5 off: the same pass re-reads the DB and claims the mid-pass run (base behaviour kept)", async () => {
    const { agentId, agent, midPassRun } = await seedRefreshScenario(1);
    const claimer = makeQueueClaim(agent, { c5QueueOptIn: false });

    const pass1 = await claimer.startNextQueuedRunForAgent(agentId);

    expect(claims).toContain(midPassRun());         // DB 재읽기가 도중 생긴 run 을 같은 pass 에 가져온다
    expect(await runStatus(midPassRun())).toBe("running");
    expect(pass1.map((run) => run.id)).toEqual([midPassRun()]);
  }, 30_000);

  it("[2] 2 slots, 4 blocked + 1 claimable deferred owner wakes: the 5th is still reached through the read window", async () => {
    const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns: 2 });
    const occupier = await insertHeartbeatRun(companyId, agentId, { ...(await seedMissionIssue(companyId, agentId)), createdAt: minutesAgo(60), status: "running" });
    const blocked: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { missionId, issueId } = await seedMissionIssue(companyId, agentId);
      await db.update(issues).set({ executionRunId: occupier }).where(eq(issues.id, issueId)); // issue 가 실행 중 → 승격 불가
      blocked.push(await insertDeferredOwnerWake(companyId, agentId, { missionId, issueId, requestedAt: minutesAgo(40 - i * 5) }));
    }
    const free = await seedMissionIssue(companyId, agentId);
    const fifth = await insertDeferredOwnerWake(companyId, agentId, { ...free, requestedAt: minutesAgo(5) });

    await makeQueueClaim(agent).startNextQueuedRunForAgent(agentId);

    const fifthRun = await wakeRunId(fifth);
    expect(fifthRun).toBeTruthy();                  // 막힌 4개 뒤 claimable 5번째도 승격된다(읽기 창 = 4×남은 슬롯)
    expect(claims).toEqual([fifthRun!]);            // 정확히 하나만 클레임한다
    for (const wakeId of blocked) expect(await wakeRunId(wakeId)).toBeNull();
  }, 30_000);

  it("[3 model] a throwing oldest wake does not stop the later claimable run; the error surfaces after the rest of the pass", async () => {
    const warn = vi.spyOn(logger, "warn");
    const runLater = { id: randomUUID() } as unknown as RunRow;
    const claim = vi.fn(async (): Promise<{ kind: "claimed"; run: RunRow }> => ({ kind: "claimed", run: runLater }));
    const promoteTail = vi.fn(async (): Promise<RunRow[]> => []);
    const deps: QueueClaims = {
      c5QueueOptIn: true,
      selectRuns: async () => [{ run: runLater, id: runLater.id, queueClass: 1, queueRequestedAt: minutesAgo(10) }],
      selectWakeCandidates: async () => [{ id: "wake-throw", queueClass: 1, queueRequestedAt: minutesAgo(30) }],
      promoteWake: vi.fn(async (): Promise<RunRow | null> => { throw new Error("wake promotion exploded"); }),
      promoteTail, claim, publish: () => {},
    };

    await expect(claimAvailableHeartbeatRuns(deps, 2)).rejects.toThrow("wake promotion exploded");

    expect(claim).toHaveBeenCalledTimes(1);         // 뒤의 claimable run 은 시도되었다(막히지 않는다)
    expect(claim).toHaveBeenCalledWith(runLater);
    expect(promoteTail).toHaveBeenCalledTimes(1);   // pass 나머지(꼬리)까지 실행된 뒤 재던진다
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ wakeupRequestId: "wake-throw" }), "heartbeat_queue_wake_promotion_failed");
    warn.mockRestore();
  }, 30_000);

  it("[3] a throwing correction wake lets the later queued run be claimed and the error still rejects the caller", async () => {
    const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns: 1 });
    const wakeIssue = await seedMissionIssue(companyId, agentId);
    const laterIssue = await seedMissionIssue(companyId, agentId);
    await insertCorrectionWake(companyId, agentId, { ...wakeIssue, requestedAt: minutesAgo(30) });
    const runLater = await insertHeartbeatRun(companyId, agentId, { ...laterIssue, createdAt: minutesAgo(10), status: "queued" });
    const executed: string[] = [];
    const claimer = makeQueueClaim(agent, {
      deliverCorrection: async () => { throw new Error("correction delivery exploded"); },
      onExecute: (runId) => { executed.push(runId); },
    });

    await expect(claimer.startNextQueuedRunForAgent(agentId)).rejects.toThrow("correction delivery exploded");

    expect(claims).toContain(runLater);             // 교정 wake 예외가 뒤 run 클레임을 막지 않는다
    expect(executed).toEqual([]);                   // pass 재던짐 시 claimed run 은 실행되지 않는다(기존 r4 row 13 계약: 프로브는 claimedProbeRunIds 로 반납)
  }, 30_000);

  it("[3 guard] QaCorrectionRootOwnerRequired from a wake propagates immediately and aborts the pass (base control signal)", async () => {
    const runLater = { id: randomUUID() } as unknown as RunRow;
    const claim = vi.fn(async (): Promise<{ kind: "claimed"; run: RunRow }> => ({ kind: "claimed", run: runLater }));
    const deps: QueueClaims = {
      c5QueueOptIn: true,
      selectRuns: async () => [{ run: runLater, id: runLater.id, queueClass: 1, queueRequestedAt: minutesAgo(10) }],
      selectWakeCandidates: async () => [{ id: "wake-control", queueClass: 1, queueRequestedAt: minutesAgo(30) }],
      promoteWake: vi.fn(async (): Promise<RunRow | null> => { throw new QaCorrectionRootOwnerRequired(); }),
      promoteTail: vi.fn(async (): Promise<RunRow[]> => []), claim, publish: () => {},
    };

    await expect(claimAvailableHeartbeatRuns(deps, 2)).rejects.toBeInstanceOf(QaCorrectionRootOwnerRequired);

    expect(claim).not.toHaveBeenCalled();           // 제어 신호는 기준처럼 pass 를 즉시 중단한다(경고로 삼키지 않는다)
  }, 30_000);
});
