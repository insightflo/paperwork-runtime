// server/src/services/heartbeat-queue-claim.ts
//
// [파일 목적] heartbeat.ts L749-L779/L1403-L1461(추출 시점)의 queued run claim/기동 함수군 —
//   동작 무변경. heartbeatService 클로저 값은 deps 로 주입받는다. executeRun/resumeQueuedRuns/
//   drainC5RootNotifications/followupQueueDeps/cancelRunInternal 은 heartbeatService 본문 뒤쪽에서
//   정의되는 전방 참조라 late-bound getter/콜백으로 주입해 TDZ 나 순환 import 를 만들지 않는다.
import { and, asc, eq, is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperwork/db";
import type { agents } from "@paperwork/db";
import { parseObject } from "../adapters/utils.js";
import { logger } from "../middleware/logger.js";
import { publishLiveEvent } from "./live-events.js";
import { globalProviderPacingTracker, resolveProviderPacingTarget } from "./heartbeat-provider-pacing-tracker.js";
import { providerBackoffClaimGate } from "./heartbeat-overload-backoff.js";
import { createHeartbeatC5SharedAdmission, mergeHeartbeatRootNotifications } from "./heartbeat-c5-runtime-context.js";
import {
  assertHeartbeatRecoveryAdmission, claimAvailableHeartbeatRuns, claimQueuedRunWithRecoveryGuard,
  type ClaimOutcome, type MergedQueueRunCandidate,
} from "./heartbeat-recovery-guard.js";
import { createReplacementRootNotifications, currentReplacementRootNotifications, isQaCorrectionRootOwnerRequired, type ReplacementRootNotifications } from "./issue-assignment-wakeup.js";
import { QaCorrectionClaimRejected, withQaCorrectionClaimRoot } from "./workflow/control-flow/qa-correction-claim-root.js";
import type { QaFileOwnerRuntime } from "./workflow/control-flow/qa-remediation-runtime.js";
import { parseHeartbeatPolicy } from "./heartbeat-concurrency-limit.js";
import { withAgentStartLock } from "./heartbeat-start-lock.js";
import { resolveBlockedPrimaryClaim } from "./heartbeat-blocked-primary.js";
import { globalUsageLimitGate } from "./usage-limit-gate.js";
import { promoteQueuedWakeupRequest, type HeartbeatFollowupQueueDeps } from "./heartbeat-followup-queue.js";
import { selectPauseResumeCandidates } from "./heartbeat-pause-delivery.js";
import { attemptPauseResumeDelivery } from "./heartbeat-pause-terminal-mission.js";
import { wakeupPriorityClass, selectQueuedWakeupRequestIds } from "./quality/native-wake.js";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import { publishQueuedRun } from "./heartbeat-queue-lifecycle.js";
import { trackHeartbeatExecution } from "./heartbeat-execution-tracker.js";
import { runtimeExecutionLifecycle } from "./runtime-execution-lifecycle.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;

/**
 * HeartbeatQueueClaimDeps — heartbeatService 클로저가 보유한 상태/함수의 주입 계약.
 * 뒤늦게 정의되는 전방 참조는 getter 로 늦게 바인딩한다(정의 순서와 무관하게 TDZ 없음).
 */
export type HeartbeatQueueClaimDeps = {
  readonly db: Db;
  readonly c5OwnerRuntime: QaFileOwnerRuntime;
  readonly getAgent: (agentId: string) => Promise<typeof agents.$inferSelect | null>;
  readonly countRunningRunsForAgent: (agentId: string) => Promise<number>;
  readonly cancelRun: (runId: string, reason: string, resumeQueue: boolean) => Promise<unknown>;
  readonly setWakeupStatus: (
    wakeupRequestId: string | null | undefined,
    status: string,
    patch?: Partial<typeof agentWakeupRequests.$inferInsert>,
  ) => Promise<void>;
  readonly recordQueueTransitionEvent: (input: {
    companyId: string;
    missionId?: string | null;
    issueId?: string | null;
    wakeupRequestId?: string | null;
    heartbeatRunId?: string | null;
    workflowRunId?: string | null;
    workflowStepRunId?: string | null;
    eventType: string;
    layer: string;
    decision?: string | null;
    reason?: string | null;
    reasonCode?: string | null;
    idempotencyKey: string;
    payload?: Record<string, unknown>;
  }) => Promise<void>;
  readonly getExecuteRun: () => (runId: string) => Promise<void>;
  readonly getResumeQueuedRuns: () => (agentId?: string) => Promise<void>;
  readonly getDrainC5RootNotifications: () => (notifications: ReplacementRootNotifications) => Promise<void>;
  readonly getFollowupQueueDeps: () => HeartbeatFollowupQueueDeps;
};

export const CLAIM_HOLD_EVENT_TYPE = "queue_claim_held";
export const CLAIM_HOLD_EVENT_LAYER = "queue_claim";
export const CLAIM_HOLD_REASON_CODES = [
  "c5_held",
  "unknown",
  "root_deferred",
  "blocked_primary",
  "pacing",
  "retry_backoff",
] as const;
export type ClaimHoldReasonCode = (typeof CLAIM_HOLD_REASON_CODES)[number];

/** Fixed event reason for every claim refusal that leaves the run queued. c5_unknown is an
 *  unknown error, so its code is `unknown`; an error message is never used as a reason. */
export function claimHoldReasonCode(outcome: ClaimOutcome): ClaimHoldReasonCode | null {
  if (outcome.kind === "c5_held") return "c5_held";
  if (outcome.kind === "c5_unknown") return "unknown";
  if (outcome.kind === "root_deferred") return "root_deferred";
  if (outcome.kind === "waiting") {
    if (outcome.reason === "blocked_primary") return "blocked_primary";
    if (outcome.reason === "pacing") return "pacing";
    if (outcome.reason === "retry_backoff") return "retry_backoff";
    return "unknown";
  }
  return null;
}

type ClaimHoldRun = Pick<HeartbeatRunRow,
  "id" | "companyId" | "issueId" | "wakeupRequestId" | "workflowStepRunId" | "contextSnapshot" | "error">;
type ClaimHoldEventWriter = (
  input: Parameters<HeartbeatQueueClaimDeps["recordQueueTransitionEvent"]>[0],
) => Promise<void>;

/** One structured event per run and reason code. The write is isolated: a failing event
 *  writer must never abort the claim pass. */
export async function recordClaimHoldForOutcome(
  write: ClaimHoldEventWriter,
  run: ClaimHoldRun,
  outcome: ClaimOutcome,
): Promise<ClaimHoldReasonCode | null> {
  const code = claimHoldReasonCode(outcome);
  if (!code) return null;
  try {
    await write({
      companyId: run.companyId,
      missionId: readNonEmptyString(parseObject(run.contextSnapshot).missionId),
      issueId: run.issueId,
      wakeupRequestId: run.wakeupRequestId,
      heartbeatRunId: run.id,
      workflowStepRunId: run.workflowStepRunId,
      eventType: CLAIM_HOLD_EVENT_TYPE,
      layer: CLAIM_HOLD_EVENT_LAYER,
      decision: "queued",
      reason: code,
      reasonCode: code,
      idempotencyKey: `queue-claim-held:${run.id}:${code}`,
      payload: { schemaVersion: 1, reasonCode: code },
    });
  } catch (error) {
    logger.warn({ err: error, runId: run.id, reasonCode: code }, "queue_claim_hold_event_failed");
  }
  return code;
}

/** [WAKE-STARVATION-1224] 병합 큐 순서 키: linked wake 의 class/requestedAt, 없으면 run 자체
 *   mission/workflow 필드와 createdAt. 읽기 상한이 없으므로 wake 뒤의 같은 미션 run 도 walk 에 들어간다. */
async function selectMergedQueuedRunCandidates(db: Db, agentId: string): Promise<MergedQueueRunCandidate[]> {
  const rows = await db
    .select({
      run: heartbeatRuns,
      wakeRequestedAt: agentWakeupRequests.requestedAt,
      wakeRequestedByActorType: agentWakeupRequests.requestedByActorType,
      wakeTriggerDetail: agentWakeupRequests.triggerDetail,
      wakeMissionId: agentWakeupRequests.missionId,
      wakeWorkflowRunId: agentWakeupRequests.workflowRunId,
      wakeWorkflowStepRunId: agentWakeupRequests.workflowStepRunId,
    })
    .from(heartbeatRuns)
    .leftJoin(agentWakeupRequests, eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId))
    .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "queued")))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id));
  return rows.map((row) => {
    const context = parseObject(row.run.contextSnapshot);
    const linkedWake = row.wakeRequestedAt !== null;
    return {
      run: row.run,
      id: row.run.id,
      queueClass: linkedWake
        ? wakeupPriorityClass({
          requestedByActorType: row.wakeRequestedByActorType,
          triggerDetail: row.wakeTriggerDetail,
          missionId: row.wakeMissionId,
          workflowRunId: row.wakeWorkflowRunId,
          workflowStepRunId: row.wakeWorkflowStepRunId,
        })
        : wakeupPriorityClass({
          missionId: readNonEmptyString(context.missionId),
          workflowRunId: readNonEmptyString(context.workflowRunId),
          workflowStepRunId: row.run.workflowStepRunId,
        }),
      queueRequestedAt: row.wakeRequestedAt ?? row.run.createdAt,
    };
  });
}

/** [WAKE-STARVATION-1224] 병합 walk 뒤 꼬리 승격: pause-resume 전달 후 deferred owner wake(오늘 순서).
 *   [rework r2] readWindow 는 deferred owner wake 후보 읽기 상한으로 승격 개수(limit)와 별개다 —
 *   증분 승격 limit=1 이 기준의 4×남은 슬롯 읽기 창을 4행으로 줄이지 않게 호출자가 전달한다. */
async function promoteFollowupTailForAgent(deps: HeartbeatFollowupQueueDeps, agent: typeof agents.$inferSelect, limit: number, readWindow?: number) {
  const { db } = deps;
  if (limit <= 0 || is(db, PgTransaction)) return [];
  const promoted: Array<typeof heartbeatRuns.$inferSelect> = [];
  // A savepoint cannot own pause delivery.
  for (const candidate of await selectPauseResumeCandidates(db, agent.id)) {
    if (promoted.length >= limit) break;
    const child = await attemptPauseResumeDelivery(db, agent.id, candidate.id);
    // A concurrent winner may already be running: never present it as a new claim/start.
    if (child?.status === "queued") promoted.push(child);
  }
  if (promoted.length < limit && deps.promoteDeferredOwner) {
    promoted.push(...await deps.promoteDeferredOwner(agent, limit - promoted.length, readWindow));
  }
  return promoted;
}

export function createHeartbeatQueueClaim(deps: HeartbeatQueueClaimDeps) {
  const {
    db, c5OwnerRuntime, getAgent, countRunningRunsForAgent, cancelRun, setWakeupStatus, recordQueueTransitionEvent,
    getExecuteRun, getResumeQueuedRuns, getDrainC5RootNotifications, getFollowupQueueDeps,
  } = deps;

  async function claimQueuedRun(run: typeof heartbeatRuns.$inferSelect,
    notificationSink?: ReplacementRootNotifications) {
    const backoffGate = providerBackoffClaimGate(run.contextSnapshot, new Date(), run.retryOfRunId);
    // [WAKE-STARVATION-1224] 사전-클레임 대기 세 가지는 not_claimed 정지 대신 waiting 스킵 결과로
    //   돌려준다 — 병합 큐 walk 가 같은 pass 의 뒤 항목을 계속 시도하게 한다.
    if (backoffGate === "wait" || backoffGate === "invalid") {
      await recordClaimHoldForOutcome(recordQueueTransitionEvent, run, { kind: "waiting", reason: "retry_backoff" });
      return { kind: "waiting" as const, reason: "retry_backoff" as const };
    }
    const ownerRuntime = c5OwnerRuntime;
    if (is(db, PgTransaction) && !ownerRuntime) {
      // Validate correction ancestry before registering; a savepoint cannot own execution.
      try {
        await withQaCorrectionClaimRoot(db, run,
          tx => assertHeartbeatRecoveryAdmission(tx, run), async () => {
            currentReplacementRootNotifications(db)?.agentIds.add(run.agentId);
          });
      } catch (error) {
        // Preserve the ordinary claim refusal contract while correction errors still abort.
        if (isQaCorrectionRootOwnerRequired(error) || error instanceof QaCorrectionClaimRejected) throw error;
        await cancelRun(run.id, error instanceof Error ? error.message : "Heartbeat claim refused", false);
        return { kind: "not_claimed" as const };
      }
      // Keep the durable row queued for the owning root drain or scheduler after commit.
      await recordClaimHoldForOutcome(recordQueueTransitionEvent, run, { kind: "root_deferred" });
      return { kind: "root_deferred" as const };
    }
    // [PROVIDER-OUTAGE-FAILOVER S2a] 1차 target 이 blocked 되어 있으면 대체/대기 결정을 pacing 보다
    //   먼저 내린다 — 대체된 실행 target(스탬프된 context)의 circuit/cooldown 이 평가되게 하고,
    //   대기 사유면 클레임하지 않는다(실패 run 도 만들지 않는다). 거부된 클레임은 프로브를 반납한다.
    const agent = await getAgent(run.agentId);
    const blockedPrimary = await resolveBlockedPrimaryClaim({ db, run, agent });
    if (blockedPrimary.kind === "wait") {
      await recordClaimHoldForOutcome(recordQueueTransitionEvent, run, { kind: "waiting", reason: "blocked_primary" });
      return { kind: "waiting" as const, reason: "blocked_primary" as const };
    }
    const claimRun = blockedPrimary.run;
    const releaseBlockedPrimaryProbe = () => {
      if (blockedPrimary.kind === "proceed" && blockedPrimary.probeAcquired) {
        globalUsageLimitGate.releaseProviderProbeForRun(run.id);
      }
    };
    const pacingTarget = resolveProviderPacingTarget(claimRun, agent);
    if (!globalProviderPacingTracker.canClaimRun(pacingTarget)) {
      releaseBlockedPrimaryProbe();
      await recordClaimHoldForOutcome(recordQueueTransitionEvent, run, { kind: "waiting", reason: "pacing" });
      return { kind: "waiting" as const, reason: "pacing" as const };
    }
    const sharedAdmission = ownerRuntime ? createHeartbeatC5SharedAdmission(ownerRuntime) : undefined;
    let result;
    try {
      result = await claimQueuedRunWithRecoveryGuard({
        db, sharedAdmission, cancelRun, recordQueueTransitionEvent, publishLiveEvent, setWakeupStatus,
      }, claimRun);
    } catch (error) {
      // [PROVIDER-OUTAGE-FAILOVER rework r4 row 7] 프로브를 든 클레임이 가드에서 예외로 끝나면 리스를
      //   반납한 뒤 같은 에러를 그대로 되던진다 — 실행되지 않은 run 이 리스를 15분 붙잡으면 안 된다.
      releaseBlockedPrimaryProbe();
      throw error;
    }
    // [PROVIDER-OUTAGE-FAILOVER rework r3] "claimed" 가 아니면 프로브 리스를 항상 반납한다: run 이
    //   시작되지 않고 queued 로 남는 c5_held/root_deferred 도 executeRun 경로를 타지 않으므로
    //   heartbeat.ts 의 반납은 절대 일어나지 않고 리스가 15분 붙잡힌다(검증자 D1 잔건).
    if (result.kind !== "claimed") {
      releaseBlockedPrimaryProbe();
    }
    if (result.kind !== "claimed") {
      await recordClaimHoldForOutcome(recordQueueTransitionEvent, claimRun, result);
    }
    if (result.kind === "claimed") globalProviderPacingTracker.acquire(result.run.id, pacingTarget.key, result.run.agentId);
    if (sharedAdmission && notificationSink) mergeHeartbeatRootNotifications(notificationSink, sharedAdmission.outerNotifications);
    return result;
  }

  async function startNextQueuedRunForAgent(agentId: string) {
    // [HB-3] heartbeatService 뒤쪽에서 정의되는 전방 참조는 호출 시점에 늦게 바인딩한다(TDZ 없음).
    const executeRun = getExecuteRun();
    const resumeQueuedRuns = getResumeQueuedRuns();
    const drainC5RootNotifications = getDrainC5RootNotifications();
    const followupQueueDeps = getFollowupQueueDeps();
    const c5QueueOptIn = Boolean(c5OwnerRuntime);
    const c5Notifications = c5QueueOptIn ? createReplacementRootNotifications() : null;
    const claimedRuns = await withAgentStartLock(agentId, async () => {
      const agent = await getAgent(agentId);
      if (!agent) return [];
      if (agent.status === "paused" || agent.status === "terminated" || agent.status === "pending_approval") {
        return [];
      }
      const policy = parseHeartbeatPolicy(agent);
      const runningCount = await countRunningRunsForAgent(agentId);
      const availableSlots = Math.max(0, policy.maxConcurrentRuns - runningCount);
      if (availableSlots <= 0) return [];

      // [PROVIDER-OUTAGE-FAILOVER rework r4 row 13] 클레임 루프가 도중에 예외로 끝나면 이미 claimed 된
      //   run 은 실행되지 못하고 리스만 붙잡는다 — claimed id 를 모았다가 반납 후 같은 에러를 재던진다.
      const claimedProbeRunIds = new Set<string>();
      let claimedRuns: Awaited<ReturnType<typeof claimAvailableHeartbeatRuns>>;
      try {
        // [WAKE-STARVATION-1224] run·wake 를 (class, 원래 요청 시각, id) 한 줄로 병합해 걷는다.
        //   wake 후보만 4×슬롯 읽기 상한; run 은 전부. 승격은 followup-queue 의 기존 입장 검사를 그대로 쓴다.
        claimedRuns = await claimAvailableHeartbeatRuns({
          c5QueueOptIn,
          selectRuns: () => selectMergedQueuedRunCandidates(db, agentId),
          selectWakeCandidates: (slots) => selectQueuedWakeupRequestIds(db, agent, slots),
          promoteWake: (wakeId) => promoteQueuedWakeupRequest(followupQueueDeps, agent, wakeId),
          promoteTail: (limit, readWindow) => promoteFollowupTailForAgent(followupQueueDeps, agent, limit, readWindow),
          claim: run => claimQueuedRun(run, c5Notifications ?? undefined).then((result) => {
            if (result.kind === "claimed") claimedProbeRunIds.add(result.run.id);
            return result;
          }),
          publish: publishQueuedRun,
        }, availableSlots);
      } catch (error) {
        // [PR-1672 review item 3] 프로브 리스와 함께 pacing inflight 슬롯도 반납한다 — 실행을
        //   타지 않은 claimed run 이 executeRun 의 finally(L328) 대신 여기서 슬롯을 놓아야 한다.
        for (const claimedRunId of claimedProbeRunIds) {
          globalUsageLimitGate.releaseProviderProbeForRun(claimedRunId);
          globalProviderPacingTracker.release(claimedRunId);
        }
        throw error;
      }

      for (const claimedRun of claimedRuns) {
        const execution = executeRun(claimedRun.id).catch((err) => {
          logger.error({ err, runId: claimedRun.id }, "queued heartbeat execution failed");
        }).finally(() => {
          globalProviderPacingTracker.release(claimedRun.id);
          // [PROVIDER-OUTAGE-FAILOVER rework r4 row 12] executeRun 이 클레임 직후 조기 return 하면
          //   heartbeat.ts 의 실행 finally 는 도달하지 않는다 — 실행 종료 시 이 run 의 프로브 리스를
          //   함께 놓아준다(리스가 없으면 no-op, 다른 run 이 잡은 리스는 runId 범위라 건드리지 않는다).
          globalUsageLimitGate.releaseProviderProbeForRun(claimedRun.id);
        });
        // [C5 queue drain guard] 성공한 정착 run 만 같은 agent 의 queued wake/run 을 한 번 더 승격한다.
        //   실행 중에 만들어진 정착 wake(QA refire 등)는 그 run 이 유일한 슬롯을 점유한 탓에
        //   after-commit drain 시점에 승격되지 못하고 회수 lane(기본 5분)까지 기다려야 한다.
        //   다만 실패/재시도 run 이나 종료(flush) 중에 승격하면 shutdown 재시작 계약(queued 유지)과
        //   재시도 예산 판정이 깨지므로(2026-11-07 #623 회귀), 성공 && 비-종료일 때만 승격한다.
        //   승격은 기존 startNextQueuedRunForAgent 경로를 그대로 써 중복 실행을 만들지 않는다.
        const drained = execution.then(async () => {
          if (runtimeExecutionLifecycle.shutdownState()) return;
          const settled = await db
            .select({ status: heartbeatRuns.status })
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, claimedRun.id))
            .then((rows) => rows[0] ?? null);
          if (settled?.status !== "succeeded") return;
          await resumeQueuedRuns(claimedRun.agentId);
        }).catch((err) => {
          logger.warn({ err, agentId: claimedRun.agentId }, "post-run heartbeat queue drain failed");
        });
        trackHeartbeatExecution(db, drained);
      }
      return claimedRuns;
    });
    if (c5Notifications) await drainC5RootNotifications(c5Notifications);
    return claimedRuns;
  }

  return { claimQueuedRun, startNextQueuedRunForAgent };
}
