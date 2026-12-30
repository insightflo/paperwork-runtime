// [WAKE-STARVATION-1224 Stage B rework r1] 병합 큐 꼬리(tail) 승격의 대기 상한 계약.
// 검증자 P1(fk_b54313e569f9): claimAvailableHeartbeatRuns 이 꼬리를 promoteTail(남은 슬롯) 한 번의
//   묶음으로 승격한 뒤 클레임하면서 blocked_primary/pacing 대기 상한(waitingBlocked < slots)을
//   항목 사이에 다시 평가하지 않는다 — 빈 슬롯 2개 + 블록을 기다리는 queued run 1개 + deferred
//   owner wake 2개에서 run 3개가 블록을 기다리게 된다(상한은 2).
// 수정 계약: 꼬리도 promoteTail(1) 을 루프로 돌며 매 호출 직전에 정지/클레임/대기/승격 상한을
//   재확인하고, 호출이 비어 있으면(승격 가능한 꼬리 항목이 더 없으면) 정지한다. pause-resume 이
//   deferred owner wake 보다 먼저라는 순서는 promoteTail 내부(heartbeat-queue-claim.ts)가 유지한다.
// k-tail 두 시험은 기준(0611d5423)에서 실패해야 하고 guard 는 보호 시험이다.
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
import { globalUsageLimitGate, type UsageLimitKey } from "../services/usage-limit-gate.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

// 통합 시험은 클레임 가드만 모듈 경계에서 대체한다: 병합 walk(claimAvailableHeartbeatRuns)와
// 모든 사전 클레임 게이트(backoff/blocked-primary/pacing, deferred owner 승격)는 실제 코드다.
const { claimGuardMock } = vi.hoisted(() => ({ claimGuardMock: vi.fn() }));
vi.mock("../services/heartbeat-recovery-guard.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/heartbeat-recovery-guard.js")>(),
  claimQueuedRunWithRecoveryGuard: claimGuardMock,
}));

type RunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;
const DEFERRED_CONTEXT_KEY = "_paperclipWakeContext"; // heartbeat.ts DEFERRED_WAKE_CONTEXT_KEY 값
const PRIMARY: UsageLimitKey = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const noFallback = { command: "claude", provider: "anthropic", model: "claude-primary-model" };
const minutesAgo = (min: number) => new Date(Date.now() - min * 60_000);

let db!: Db;
let opened!: Awaited<ReturnType<typeof terminalDatabase>>;
const claims: string[] = [];

beforeAll(async () => {
  opened = await terminalDatabase();
  db = opened.db;
}, 60_000);

beforeEach(() => {
  claimGuardMock.mockReset();
  globalUsageLimitGate.clear();
  claims.length = 0;
  claimGuardMock.mockImplementation(async (_deps: unknown, run: RunRow) => {
    claims.push(run.id);
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued")));
    return { kind: "claimed", run };
  });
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

afterAll(async () => {
  await opened?.close();
});

async function seedAgent(input: { maxConcurrentRuns?: number; adapterType?: string; adapterConfig?: Record<string, unknown> } = {}) {
  const companyId = randomUUID(), agentId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: "Tail cap co",
    issuePrefix: `TC${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  const [agent] = await db.insert(agents).values({
    id: agentId, companyId, name: "Tail cap runner", role: "engineer", status: "active",
    adapterType: input.adapterType ?? "process", adapterConfig: input.adapterConfig ?? {},
    runtimeConfig: { heartbeat: { maxConcurrentRuns: input.maxConcurrentRuns ?? 1 } }, permissions: {},
  }).returning();
  return { companyId, agentId, agent: agent! };
}

async function seedMissionIssue(companyId: string, agentId: string) {
  const missionId = randomUUID(), issueId = randomUUID();
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Tail cap mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "Tail cap issue", status: "todo", assigneeAgentId: agentId,
  });
  return { missionId, issueId };
}

async function insertQueuedRun(companyId: string, agentId: string, input: { missionId: string; issueId: string; createdAt: Date }) {
  const id = randomUUID();
  await db.insert(heartbeatRuns).values({
    id, companyId, agentId, issueId: input.issueId, invocationSource: "assignment", triggerDetail: "system",
    status: "queued", wakeupRequestId: null, retryOfRunId: null,
    contextSnapshot: { issueId: input.issueId, missionId: input.missionId },
    createdAt: input.createdAt, updatedAt: input.createdAt,
  });
  return id;
}

/** deferred owner wake: status=deferred_issue_execution, runId 없음, 문맥은 payload 의
 *  DEFERRED_WAKE_CONTEXT_KEY 아래에 저장한다(heartbeat-enqueue-wakeup 저장 형태). */
async function insertDeferredOwnerWake(companyId: string, agentId: string, input: { missionId: string; issueId: string; requestedAt: Date }) {
  const id = randomUUID();
  const context = { issueId: input.issueId, missionId: input.missionId };
  await db.insert(agentWakeupRequests).values({
    id, companyId, agentId, source: "automation", triggerDetail: "system", reason: "issue_execution_deferred",
    payload: { ...context, [DEFERRED_CONTEXT_KEY]: context },
    status: "deferred_issue_execution", requestKind: "issue_execution_deferred",
    issueId: input.issueId, missionId: input.missionId,
    requestedByActorType: "system", requestedAt: input.requestedAt,
  });
  return id;
}

function makeQueueClaim(agent: AgentRow) {
  const promotionDeps: HeartbeatFollowupPromotionDeps = {
    deferredWakeContextKey: DEFERRED_CONTEXT_KEY,
    issueRunStartStatuses: ["backlog", "todo", "in_progress", "blocked"],
    enrichWakeContextSnapshot,
    resolveSessionBeforeForWakeup: async () => null,
  };
  const followupQueueDeps: HeartbeatFollowupQueueDeps = {
    db, deferredWakeContextKey: DEFERRED_CONTEXT_KEY,
    promotedRejectIssueStatuses: new Set(["done", "cancelled"]),
    enrichWakeContextSnapshot, isWorkflowStepResumeWake,
    getInvocationBlock: async () => null,
    promote: (tx, input) => runWakePromotion(promotionDeps, tx, input),
    promoteDeferredOwner: (owner, limit) => promoteStoredDeferredWakes(db, promotionDeps, owner, limit, isWorkflowStepResumeWake),
  };
  return createHeartbeatQueueClaim({
    db,
    c5OwnerRuntime: {} as unknown as QaFileOwnerRuntime, // production always opts in; false hides the defect
    getAgent: async () => agent,
    countRunningRunsForAgent: async () => 0,
    cancelRun: async () => {},
    setWakeupStatus: async () => {},
    recordQueueTransitionEvent: async () => {},
    getExecuteRun: () => async () => {},
    getResumeQueuedRuns: () => async () => {},
    getDrainC5RootNotifications: () => async () => {},
    getFollowupQueueDeps: () => followupQueueDeps,
  });
}

const wakeRunId = async (wakeId: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)))[0]?.runId ?? null;
const agentRunIds = async (agentId: string) => (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).map((row) => row.id);

describe("merged heartbeat queue tail wait cap (rework r1)", () => {
  it("[k tail] during a provider block deferred owner wakes wait behind the cap: exactly slot-count runs, repeated passes add none", async () => {
    const { companyId, agentId, agent } = await seedAgent({ adapterType: "claude_local", adapterConfig: noFallback, maxConcurrentRuns: 2 });
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY, { reason: "entitlement" });
    const blocked = await seedMissionIssue(companyId, agentId);
    const ownerA = await seedMissionIssue(companyId, agentId);
    const ownerB = await seedMissionIssue(companyId, agentId);
    // 빈 슬롯 2개 중 1번째 대기자: 모든 게이트를 지나 provider 블록만 남은 queued run
    await insertQueuedRun(companyId, agentId, { ...blocked, createdAt: minutesAgo(30) });
    // 꼬리의 deferred owner wake 2개
    const dOld = await insertDeferredOwnerWake(companyId, agentId, { ...ownerA, requestedAt: minutesAgo(20) });
    const dNew = await insertDeferredOwnerWake(companyId, agentId, { ...ownerB, requestedAt: minutesAgo(10) });
    const claimer = makeQueueClaim(agent);

    await claimer.startNextQueuedRunForAgent(agentId);

    // 블록을 기다리는 run 은 정확히 슬롯 수(2): walk 의 queued run + 꼬리 deferred owner wake 1개
    expect(await agentRunIds(agentId)).toHaveLength(2);
    expect(await wakeRunId(dOld)).toBeTruthy(); // 오래된 deferred owner wake 만 승격된다
    expect(await wakeRunId(dNew)).toBeNull(); // 세 번째 대기자는 상한이 막는다
    expect(claims).toEqual([]);

    await claimer.startNextQueuedRunForAgent(agentId); // repeated pass
    expect(await agentRunIds(agentId)).toHaveLength(2); // 쌓이지 않는다
    expect(await wakeRunId(dNew)).toBeNull();
    expect(claims).toEqual([]);
  });

  it("[k tail model] pause-resume deliveries obey the same tail wait cap, one promoteTail(1) increment at a time", async () => {
    // claimAvailableHeartbeatRuns 를 직접 구동한다. promoteTail 스텁은 실제 꼬리 생산자
    // (promoteFollowupTailForAgent → attemptPauseResumeDelivery → deliverPauseResume)의 계약을
    // 모델링한다: 성공한 pause-resume 전달은 receipt.payload.delivery 를 남겨 같은 영수증이 다시
    // 후보로 선택되지 않고(selectPauseResumeCandidates 의 delivery=null 필터), 호출당 최대 limit 개의
    // fresh queued 자식 run 만 돌려준다(같은 run 반복 없음). 실 pause 승격기의 입장 체인(head/scope/
    // receipt 정합성, quiescence)은 heartbeat-c05-queue 시험이 이미 실코드로 다룬다.
    const walkRun = { id: randomUUID() } as unknown as RunRow;
    const tailRuns: RunRow[] = [];
    const requestedAt = new Map<string, Date>([[walkRun.id, minutesAgo(30)]]);
    let undeliveredReceipts = 5; // 전달 가능한 pause 영수증은 충분하다: 상한만이 멈추는 조건이다
    const promoteTail = vi.fn(async (limit: number): Promise<RunRow[]> => {
      const count = Math.min(limit, undeliveredReceipts);
      undeliveredReceipts -= count;
      return Array.from({ length: count }, () => {
        const run = { id: randomUUID() } as unknown as RunRow;
        requestedAt.set(run.id, new Date());
        tailRuns.push(run);
        return run;
      });
    });
    const claim = vi.fn(async (): Promise<{ kind: "waiting"; reason: "blocked_primary" }> =>
      ({ kind: "waiting", reason: "blocked_primary" }));
    const deps: QueueClaims = {
      c5QueueOptIn: true,
      selectRuns: async () => [walkRun, ...tailRuns].map((run): MergedQueueRunCandidate =>
        ({ run, id: run.id, queueClass: 1, queueRequestedAt: requestedAt.get(run.id)! })),
      selectWakeCandidates: async () => [],
      promoteWake: async () => null,
      promoteTail,
      claim,
      publish: () => {},
    };

    await claimAvailableHeartbeatRuns(deps, 2);

    // 블록을 기다리는 run: walk 의 queued run 1개 + 꼬리 전달 1개 = 슬롯 수 2
    expect(tailRuns).toHaveLength(1);
    expect(promoteTail).toHaveBeenCalledTimes(1);
    expect(promoteTail.mock.calls[0]![0]).toBe(1); // 꼬리 승격은 크기 1 증분으로만 일어난다
    expect(claim).toHaveBeenCalledTimes(2); // walk 1회 + 꼬리 1회

    await claimAvailableHeartbeatRuns(deps, 2); // repeated pass: 대기 상한이 이미 찼다

    expect(tailRuns).toHaveLength(1); // 쌓이지 않는다
    expect(promoteTail).toHaveBeenCalledTimes(1); // 찬 상한은 꼬리 호출 자체를 막는다
    expect(claim).toHaveBeenCalledTimes(4); // 두 번째 pass 는 walk 재시도만 한다
  });

  it("[guard] without a provider block tail items still fill all free slots in one pass, in today's order", async () => {
    const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns: 2 });
    const ownerA = await seedMissionIssue(companyId, agentId);
    const ownerB = await seedMissionIssue(companyId, agentId);
    const dOld = await insertDeferredOwnerWake(companyId, agentId, { ...ownerA, requestedAt: minutesAgo(20) });
    const dNew = await insertDeferredOwnerWake(companyId, agentId, { ...ownerB, requestedAt: minutesAgo(10) });

    await makeQueueClaim(agent).startNextQueuedRunForAgent(agentId);

    const dOldRun = await wakeRunId(dOld), dNewRun = await wakeRunId(dNew);
    expect(dOldRun).toBeTruthy();
    expect(dNewRun).toBeTruthy();
    expect(claims).toEqual([dOldRun, dNewRun]); // 오래된 requestedAt 순서로 두 슬롯을 모두 채운다
    expect(await agentRunIds(agentId)).toHaveLength(2);
  });
});

// [S1-5] 꼬리(promoteTail) 증분 승격이 일시적 DB 오류를 던질 때의 가드 계약. 기준 코드는 꼬리 호출에
//   try/catch 가 없어 slots>=2 + claimed>0 상태에서 예외가 그대로 이스케이프 → 호출자의 catch 가
//   이미 running 으로 클레임된 run 을 실행 없이 버리고 pacing 자리(만료 없음)까지 샌다. 수정은
//   wake 승격(rework r2 item 3)과 같은 격리다: QaCorrectionRootOwnerRequired 제어 신호는 즉시 전파,
//   나머지 오류는 경고 후 꼬리만 멈추고(c5-off refresh 재읽기도 차단) exit 계약이 재던짐/반환을 정한다.
describe("merged heartbeat queue tail promotion transient error guard (S1-5)", () => {
  const stubRun = () => ({ id: randomUUID() }) as unknown as RunRow;

  it("[a] claimed>0: a transient tail error resolves the claimed runs, warns, and stops further tail promotion", async () => {
    const warn = vi.spyOn(logger, "warn");
    const run = stubRun();
    const tailError = new Error("tail promotion db hiccup");
    const promoteTail = vi.fn(async (): Promise<RunRow[]> => { throw tailError; });
    const claim = vi.fn(async (): Promise<{ kind: "claimed"; run: RunRow }> => ({ kind: "claimed", run }));
    const deps: QueueClaims = {
      c5QueueOptIn: true,
      selectRuns: async () => [{ run, id: run.id, queueClass: 1, queueRequestedAt: minutesAgo(10) }],
      selectWakeCandidates: async () => [],
      promoteWake: async () => null,
      promoteTail,
      claim,
      publish: () => {},
    };

    const claimed = await claimAvailableHeartbeatRuns(deps, 2);

    expect(claimed).toEqual([run]);               // 클레임된 run 은 그대로 반환 — 실행·자리 반납은 호출자가 한다
    expect(claim).toHaveBeenCalledTimes(1);
    expect(promoteTail).toHaveBeenCalledTimes(1); // 실패 후 꼬리 승격은 더 일어나지 않는다(break)
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: tailError }), "heartbeat_queue_tail_promotion_failed");
    warn.mockRestore();
  }, 30_000);

  it("[b] c5 off, refresh set during the tail then a transient tail error: no unguarded selectRuns re-read", async () => {
    const warn = vi.spyOn(logger, "warn");
    const run = stubRun();
    const tailRun = stubRun();
    const tailError = new Error("tail promotion db hiccup");
    const selectRuns = vi.fn(async (): Promise<MergedQueueRunCandidate[]> =>
      [{ run, id: run.id, queueClass: 1, queueRequestedAt: minutesAgo(10) }]);
    const claim = vi.fn(async (candidate: RunRow): Promise<{ kind: "claimed"; run: RunRow } | { kind: "correction_rejected" }> =>
      candidate === run ? { kind: "claimed", run } : { kind: "correction_rejected" });
    let tailCall = 0;
    const promoteTail = vi.fn(async (): Promise<RunRow[]> => {
      tailCall += 1;
      if (tailCall === 1) return [tailRun];
      throw tailError;
    });
    const deps: QueueClaims = {
      c5QueueOptIn: false,
      selectRuns,
      selectWakeCandidates: async () => [],
      promoteWake: async () => null,
      promoteTail,
      claim,
      publish: () => {},
    };

    const claimed = await claimAvailableHeartbeatRuns(deps, 3);

    expect(claimed).toEqual([run]);                // walk 클레임은 그대로 반환한다
    expect(promoteTail).toHaveBeenCalledTimes(2);  // tail 1(승격→correction_rejected) + tail 2(throw)
    expect(claim).toHaveBeenCalledTimes(2);        // walk 1회 + 꼬리 1회
    expect(selectRuns).toHaveBeenCalledTimes(1);   // 꼬리 실패 후 비보호 DB 재읽기는 일어나지 않는다
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: tailError }), "heartbeat_queue_tail_promotion_failed");
    warn.mockRestore();
  }, 30_000);

  it("[c] claimed===0: a transient tail error rethrows that error (existing failure contract kept)", async () => {
    const warn = vi.spyOn(logger, "warn");
    const tailError = new Error("tail promotion db hiccup");
    const deps: QueueClaims = {
      c5QueueOptIn: true,
      selectRuns: async () => [],
      selectWakeCandidates: async () => [],
      promoteWake: async () => null,
      promoteTail: vi.fn(async (): Promise<RunRow[]> => { throw tailError; }),
      claim: vi.fn(async (): Promise<{ kind: "not_claimed" }> => ({ kind: "not_claimed" })),
      publish: () => {},
    };

    await expect(claimAvailableHeartbeatRuns(deps, 1)).rejects.toBe(tailError);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: tailError }), "heartbeat_queue_tail_promotion_failed");
    warn.mockRestore();
  }, 30_000);

  it("[d] QaCorrectionRootOwnerRequired from the tail propagates immediately even with a claimed run, without the tail warn", async () => {
    const warn = vi.spyOn(logger, "warn");
    const run = stubRun();
    const claim = vi.fn(async (): Promise<{ kind: "claimed"; run: RunRow }> => ({ kind: "claimed", run }));
    const deps: QueueClaims = {
      c5QueueOptIn: true,
      selectRuns: async () => [{ run, id: run.id, queueClass: 1, queueRequestedAt: minutesAgo(10) }],
      selectWakeCandidates: async () => [],
      promoteWake: async () => null,
      promoteTail: vi.fn(async (): Promise<RunRow[]> => { throw new QaCorrectionRootOwnerRequired(); }),
      claim,
      publish: () => {},
    };

    await expect(claimAvailableHeartbeatRuns(deps, 2)).rejects.toBeInstanceOf(QaCorrectionRootOwnerRequired);
    expect(claim).toHaveBeenCalledTimes(1); // claimed run 이 있어도 제어 신호는 즉시 전파된다
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), "heartbeat_queue_tail_promotion_failed");
    warn.mockRestore();
  }, 30_000);

  it("[e] both wake and tail fail with nothing claimed: the first failure (wake) is rethrown by identity; both warn", async () => {
    const warn = vi.spyOn(logger, "warn");
    const wakeError = new Error("wake promotion exploded");
    const tailError = new Error("tail promotion exploded");
    const promoteWake = vi.fn(async (): Promise<RunRow | null> => { throw wakeError; });
    const promoteTail = vi.fn(async (): Promise<RunRow[]> => { throw tailError; });
    const deps: QueueClaims = {
      c5QueueOptIn: true,
      selectRuns: async () => [],
      selectWakeCandidates: async () => [{ id: "wake-fail", queueClass: 1, queueRequestedAt: minutesAgo(30) }],
      promoteWake,
      promoteTail,
      claim: vi.fn(async (): Promise<{ kind: "not_claimed" }> => ({ kind: "not_claimed" })),
      publish: () => {},
    };

    await expect(claimAvailableHeartbeatRuns(deps, 1)).rejects.toBe(wakeError);
    expect(promoteWake).toHaveBeenCalledTimes(1);
    expect(promoteTail).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ wakeupRequestId: "wake-fail" }), "heartbeat_queue_wake_promotion_failed");
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: tailError }), "heartbeat_queue_tail_promotion_failed");
    warn.mockRestore();
  }, 30_000);
});
