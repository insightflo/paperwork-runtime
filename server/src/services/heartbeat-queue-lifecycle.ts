import { and, asc, eq, inArray, is, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { activityLog, agentWakeupRequests, heartbeatRuns, workflowTransitionEvents, withTxTimeout, type Db } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { pgSqlStateOf } from "./pg-error.js";
import { publishLiveEvent } from "./live-events.js";
import { publishHeartbeatRunStatus } from "./heartbeat-agent-cancellation.js";
import { recordHeartbeatTerminalOutcomeShadow } from "./heartbeat-finalization/shadow-writes.js";
import { maybeRecordTerminalFinalization } from "./heartbeat-finalization/shadow-terminal-hook.js";
import { isTerminalHeartbeatRunStatus } from "./heartbeat-run-status.js";
import { OPERATOR_DECISION_WAKE_PREFIX } from "./operator-decision-continuation-store.js";
import { triggerShadowValidateHeartbeatTransition } from "./paperwork-engine-heartbeat-shadow.js";
import { emitHeartbeatRunObservability, type ObservableHeartbeatRun } from "../lib/observability/emitters.js";

/**
 * Canonical non-throwing boundary for emitting terminal `heartbeat.run`
 * observability without mutating caller objects or throwing on telemetry errors.
 */
export function notifyHeartbeatRunTerminalObservability(
  run: ObservableHeartbeatRun | null | undefined,
  options?: { contextSnapshotPatch?: Record<string, unknown> },
): void {
  if (!run) return;
  try {
    let enrichedRun: ObservableHeartbeatRun = run;
    if (options?.contextSnapshotPatch) {
      const baseCtx =
        run.contextSnapshot && typeof run.contextSnapshot === "object" && !Array.isArray(run.contextSnapshot)
          ? run.contextSnapshot
          : {};
      enrichedRun = {
        ...run,
        contextSnapshot: { ...baseCtx, ...options.contextSnapshotPatch },
      };
    }
    emitHeartbeatRunObservability(enrichedRun);
  } catch (err) {
    logger.warn(
      { err, runId: typeof run.id === "string" ? run.id : undefined },
      "failed to emit heartbeat run observability",
    );
  }
}

export async function recordHeartbeatQueueTransitionEvent(db: Db, input: {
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
}) {
  try {
    await db.insert(workflowTransitionEvents).values({
      companyId: input.companyId,
      missionId: input.missionId ?? null,
      issueId: input.issueId ?? null,
      wakeupRequestId: input.wakeupRequestId ?? null,
      heartbeatRunId: input.heartbeatRunId ?? null,
      workflowRunId: input.workflowRunId ?? null,
      workflowStepRunId: input.workflowStepRunId ?? null,
      eventType: input.eventType,
      layer: input.layer,
      decision: input.decision ?? null,
      reason: input.reason ?? null,
      reasonCode: input.reasonCode ?? null,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload ?? {},
    }).onConflictDoNothing();
  } catch (err) {
    // 여기 도달하는 것은 중복 키가 아니다 — 23505 는 위 onConflictDoNothing 가 (company_id,
    // idempotency_key) 부분 유니크 인덱스 충돌을 이미 흡수한다. 실제 거절만 남는다(예: uuid 가
    // 아닌 id 의 22P02, FK 대상 부재의 23503). 재시도하지 않는다: 이벤트 기록은 부수 기록이므로
    // 하나의 경고만 남긴다. 호출자의 트랜잭션 안에서 거절된 insert 는 그 트랜잭션을 여전히
    // 중단시킨다(세이브포인트 없음) — heartbeat-agent-cancellation/pause-invalidation 두 저장은
    // 훅 뒤에 `select 1` 프로브를 두고 일부러 이 중단에 의존한다: 일시정지·취소가 이벤트 없이
    // 커밋되어선 안 된다. 경고에는 식별자와 SQLSTATE 만 담는다 — 오류 본문 금지(PG 22P02
    // 메시지는 거절된 리터럴을 그대로 포함), payload·쿼리 파라미터도 담지 않는다.
    logger.warn({
      companyId: input.companyId,
      wakeupRequestId: input.wakeupRequestId ?? null,
      heartbeatRunId: input.heartbeatRunId ?? null,
      eventType: input.eventType,
      reasonCode: input.reasonCode ?? null,
      sqlState: pgSqlStateOf(err),
    }, "failed to record heartbeat queue transition event");
  }
}

export async function recordHeartbeatRunTerminalTransitionEvent(
  db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "wakeupRequestId" | "issueId" | "status" | "errorCode" | "error">,
) {
  if (!isTerminalHeartbeatRunStatus(run.status)) return;
  await recordHeartbeatQueueTransitionEvent(db, {
    companyId: run.companyId,
    heartbeatRunId: run.id,
    wakeupRequestId: run.wakeupRequestId,
    issueId: run.issueId,
    eventType: "queue_run_completed",
    layer: "heartbeat",
    decision: run.status,
    reason: run.errorCode ?? run.error ?? "run_terminal",
    reasonCode: run.errorCode ?? "run_terminal",
    idempotencyKey: `queue-run-completed:${run.id}:${run.status}`,
  });
}

// [CMP-199 coalesced wake 유실] 종료된 런에 병합(coalesced)된 채 활성 런이 컨텍스트를 소비하지 않고
// 끝나면 깨움이 영구 유실된다. operator-decision-wake:* 키의 coalesced 행은 런 종료 시
// queued 로 되돌려 기존 승격 경로(promoteQueuedWakeupRequestsForAgent)가 다시 전달하게 한다.
// 조건부 UPDATE(status='coalesced' AND run_id 일치)로 멱등: 같은 런을 두 번 sweep 하면 두 번째는 0건.
export async function requeueCoalescedWakeupsForFinishedRun(
  db: Db,
  input: { companyId: string; runId: string },
): Promise<number> {
  return withTxTimeout(db, async (tx) => {
    const rows = await tx
      .select({
        id: agentWakeupRequests.id,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
        issueIdFromPayload: sql<string | null>`${agentWakeupRequests.payload} ->> 'issueId'`,
      })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.runId, input.runId),
        eq(agentWakeupRequests.status, "coalesced"),
        sql`${agentWakeupRequests.idempotencyKey} like ${OPERATOR_DECISION_WAKE_PREFIX + "%"}`,
      ))
      .orderBy(asc(agentWakeupRequests.requestedAt));

    let requeuedCount = 0;
    for (const row of rows) {
      const updated = await tx
        .update(agentWakeupRequests)
        .set({
          status: "queued",
          runId: null,
          coalescedCount: sql`${agentWakeupRequests.coalescedCount} + 1`,
          finishedAt: null,
          updatedAt: new Date(),
        })
        .where(and(
          eq(agentWakeupRequests.id, row.id),
          eq(agentWakeupRequests.companyId, input.companyId),
          eq(agentWakeupRequests.runId, input.runId),
          eq(agentWakeupRequests.status, "coalesced"),
        ))
        .returning({ id: agentWakeupRequests.id })
        .then((updatedRows) => updatedRows[0] ?? null);
      if (!updated) continue;

      await tx.insert(activityLog).values({
        companyId: input.companyId,
        actorType: "system",
        actorId: "heartbeat",
        action: "agent_wakeup.coalesced_requeued",
        entityType: row.issueIdFromPayload ? "issue" : "wakeup_request",
        entityId: row.issueIdFromPayload ?? row.id,
        details: {
          wakeupRequestId: row.id,
          idempotencyKey: row.idempotencyKey,
          runId: input.runId,
        },
      });
      requeuedCount += 1;
    }
    return requeuedCount;
  });
}




/**
 * [run-status fencing v1] heartbeat_runs 상태 전이의 중앙 작성자.
 * opts.expectedStatuses 를 넘기면 compare-and-set 이 된다: 현재 상태가 목록에 없는
 * 행은 갱신되지 않고(죽은/취소된 실행자의 늦은 상태 기록이 새 상태를 덮어쓰는
 * 좀비쓰기 방지), 폐기 사실을 logger.info 로 남긴다. 미전달 시 기존 무조건 갱신
 * 동작을 유지한다(호환). 갱신 성공 시의 파생 기록(shadow/live event/종말 이벤트/
 * finalization)은 기존 setRunStatus 와 동일하게 수행된다.
 */
export async function setHeartbeatRunStatus(
  db: Db,
  runId: string,
  status: string,
  patch?: Partial<typeof heartbeatRuns.$inferInsert>,
  opts?: { expectedStatuses?: string[]; deferLiveEvent?: boolean; deferObservability?: boolean; expectedRun?: typeof heartbeatRuns.$inferSelect },
) {
  const expectedStatuses = opts?.expectedStatuses?.length ? opts.expectedStatuses : null;
  const updated = await db
    .update(heartbeatRuns)
    .set({ status, ...patch, updatedAt: new Date() })
    .where(
      and(eq(heartbeatRuns.id, runId),
        expectedStatuses ? inArray(heartbeatRuns.status, expectedStatuses) : undefined,
        opts?.expectedRun ? eq(heartbeatRuns.companyId, opts.expectedRun.companyId) : undefined,
        opts?.expectedRun ? eq(heartbeatRuns.agentId, opts.expectedRun.agentId) : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.issueId} is not distinct from ${opts.expectedRun.issueId}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.wakeupRequestId} is not distinct from ${opts.expectedRun.wakeupRequestId}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.workflowStepRunId} is not distinct from ${opts.expectedRun.workflowStepRunId}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.workflowExecutionGeneration} is not distinct from ${opts.expectedRun.workflowExecutionGeneration}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.executionScopeKind} is not distinct from ${opts.expectedRun.executionScopeKind}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.executionEpoch} is not distinct from ${opts.expectedRun.executionEpoch}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.executionToken} is not distinct from ${opts.expectedRun.executionToken}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.executorOwnerId} is not distinct from ${opts.expectedRun.executorOwnerId}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.executorOwnerLeaseToken} is not distinct from ${opts.expectedRun.executorOwnerLeaseToken}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.executorOwnerLeaseEpoch} is not distinct from ${opts.expectedRun.executorOwnerLeaseEpoch}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.retryOfRunId} is not distinct from ${opts.expectedRun.retryOfRunId}` : undefined,
        opts?.expectedRun ? sql`${heartbeatRuns.processLossRetryCount} is not distinct from ${opts.expectedRun.processLossRetryCount}` : undefined),
    )
    .returning()
    .then((rows) => rows[0] ?? null);
  if (!updated && expectedStatuses) {
    logger.info({ runId, attempted: status, expectedStatuses }, "fenced run-status write discarded");
  }
  if (updated) await recordHeartbeatTerminalOutcomeShadow(db, updated);

  if (updated && !opts?.deferLiveEvent) publishHeartbeatRunStatus(publishLiveEvent, updated);

  // [Task 6C] queue_run_completed event for terminal status
  if (updated) await recordHeartbeatRunTerminalTransitionEvent(db, updated);
  if (updated) await maybeRecordTerminalFinalization(db, updated, new Date());
  const deferObservability = opts?.deferObservability ?? is(db, PgTransaction);
  if (!deferObservability) notifyHeartbeatRunTerminalObservability(updated);

  if (expectedStatuses) triggerShadowValidateHeartbeatTransition({ runId, expectedStatuses, nextStatus: status, tsApplied: Boolean(updated) });
  return updated;
}


/** Metadata-only context write kept inside the designated heartbeat write module. */
export async function writeHeartbeatRunContextSnapshot(
  db: Db,
  runId: string,
  contextSnapshot: Record<string, unknown>,
  updatedAt = new Date(),
) {
  await db.update(heartbeatRuns).set({ contextSnapshot, updatedAt }).where(eq(heartbeatRuns.id, runId));
}

/**
 * Metadata-only queued-fenced context write in the designated heartbeat write module.
 * Same values as writeHeartbeatRunContextSnapshot, but the WHERE keeps status = 'queued' so a run
 * that already left the queue is never stamped; returns the updated row (undefined when no queued
 * row matched). [PROVIDER-OUTAGE-FAILOVER-1 CI conformity] persistOrReleaseProbe routes its
 * substitution/strip stamp through here so heartbeat_runs writes stay in the chokepoint layer.
 */
export async function writeQueuedHeartbeatRunContextSnapshot(
  db: Db,
  runId: string,
  contextSnapshot: Record<string, unknown>,
  updatedAt: Date,
): Promise<typeof heartbeatRuns.$inferSelect | undefined> {
  const [updated] = await db
    .update(heartbeatRuns)
    .set({ contextSnapshot, updatedAt })
    .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "queued")))
    .returning();
  return updated;
}

/** Activity keepalive for an in-flight running heartbeat run (no status transition). */
export async function touchHeartbeatRunUpdatedAt(
  db: Db,
  runId: string,
  updatedAt = new Date(),
): Promise<void> {
  await db
    .update(heartbeatRuns)
    .set({ updatedAt })
    .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "running")));
}

export function publishQueuedRun(run: typeof heartbeatRuns.$inferSelect) {
    publishLiveEvent({
      companyId: run.companyId, type: "heartbeat.run.queued",
      payload: { runId: run.id, agentId: run.agentId, invocationSource: run.invocationSource,
        triggerDetail: run.triggerDetail, wakeupRequestId: run.wakeupRequestId },
    });
  }

// [목적] queued wakeup promote 시 "이 issue 는 이미 끝났으니 재실행 거절" 판정할 terminal 상태.
//   done/completed/cancelled(canceled)/closed 는 재시도 무의미 → request failed 로 종료.
export const PROMOTED_REJECT_ISSUE_STATUSES = new Set(["done", "completed", "cancelled", "canceled", "closed", "wontfix"]);

export const ISSUE_RUN_START_STATUSES = ["backlog", "todo", "blocked", "in_review", "in_progress"];
