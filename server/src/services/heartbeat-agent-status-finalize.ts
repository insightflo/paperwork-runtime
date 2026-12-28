// server/src/services/heartbeat-agent-status-finalize.ts
//
// [파일 목적] heartbeat.ts L696-L738/L740-L747/L815-L859(추출 시점)의 에이전트 상태
//   정착(finalize)/과부하 backoff 재시도 기록 함수군 — 동작 무변경.
//   heartbeatService 클로저 값(db/retryEnqueueDeps/getAgent/appendRunEvent)은 deps 로 주입받는다.
import { and, eq, inArray, not, sql } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperwork/db";
import { AGENT_FINALIZE_WRITE_PROTECTED_STATUSES } from "@paperwork/shared";
import { logger } from "../middleware/logger.js";
import { publishLiveEvent } from "./live-events.js";
import { enqueueProcessLossRetry, type HeartbeatRetryEnqueueDeps } from "./heartbeat-retry-enqueue.js";
import { buildProviderBackoffContract, overloadBackoffEventMessage, resolveOverloadFailureHandling } from "./heartbeat-overload-backoff.js";
import { lifecycleActiveClause } from "./heartbeat-finalization/lifecycle-active.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;

/**
 * HeartbeatAgentStatusFinalizeDeps — heartbeatService 클로저가 보유한 상태/함수의 주입 계약.
 * 값이 아니라 "지금 이 순간의 heartbeatService 인스턴스"를 가리켜야 하는 항목만 담는다.
 */
export type HeartbeatAgentStatusFinalizeDeps = {
  readonly db: Db;
  readonly retryEnqueueDeps: HeartbeatRetryEnqueueDeps;
  readonly getAgent: (agentId: string) => Promise<typeof agents.$inferSelect | null>;
  readonly appendRunEvent: (
    run: HeartbeatRunRow,
    seq: number,
    event: {
      eventType: string;
      stream?: "system" | "stdout" | "stderr";
      level?: "info" | "warn" | "error";
      color?: string;
      message?: string;
      payload?: Record<string, unknown>;
    },
  ) => Promise<void>;
};

export function createHeartbeatAgentStatusFinalize(deps: HeartbeatAgentStatusFinalizeDeps) {
  const { db, retryEnqueueDeps, getAgent, appendRunEvent } = deps;

  async function recordOverloadBackoffRetry(input: {
    targetRun: typeof heartbeatRuns.$inferSelect;
    agent: typeof agents.$inferSelect;
    overloadFailure: ReturnType<typeof resolveOverloadFailureHandling>;
    eventSeq: number;
    payload: Record<string, unknown>;
    swallowEventError?: boolean;
  }): Promise<boolean> {
    let backoffRetryRun: typeof heartbeatRuns.$inferSelect | null = null;
    if (input.overloadFailure.retryQueued && input.overloadFailure.errorClass) {
      const now = new Date();
      try {
        backoffRetryRun = await enqueueProcessLossRetry(retryEnqueueDeps, input.targetRun, input.agent, now, {
          kind: "adapter_failed_transient",
          providerBackoff: buildProviderBackoffContract({
            parentRunId: input.targetRun.id,
            attempt: input.overloadFailure.attempt,
            errorClass: input.overloadFailure.errorClass,
            now,
            cooldownSec: input.overloadFailure.cooldownSec,
          }),
        });
      } catch (error) {
        logger.warn({ err: error, runId: input.targetRun.id }, "durable provider backoff retry enqueue failed");
      }
    }
    const eventPromise = appendRunEvent(input.targetRun, input.eventSeq, {
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: backoffRetryRun || !input.overloadFailure.retryQueued
        ? overloadBackoffEventMessage(input.overloadFailure)
        : "Run failed (transient server overload) — durable retry scheduling failed; ordinary settlement may proceed",
      payload: {
        ...input.payload,
        overloadAttempt: input.overloadFailure.attempt,
        cooldownSec: input.overloadFailure.cooldownSec,
        retryRunId: backoffRetryRun?.id ?? null,
      },
    });
    await (input.swallowEventError ? eventPromise.catch(() => undefined) : eventPromise);
    return Boolean(backoffRetryRun);
  }

  async function countRunningRunsForAgent(agentId: string) {
    const activeClause = await lifecycleActiveClause(db);
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agentId), activeClause));
    return Number(count ?? 0);
  }

  async function finalizeAgentStatus(
    agentId: string,
    outcome: "succeeded" | "failed" | "cancelled" | "timed_out",
  ) {
    const existing = await getAgent(agentId);
    if (!existing) return;

    if ((AGENT_FINALIZE_WRITE_PROTECTED_STATUSES as readonly string[]).includes(existing.status)) {
      return;
    }

    const runningCount = await countRunningRunsForAgent(agentId);
    const nextStatus =
      runningCount > 0
        ? "running"
        : outcome === "succeeded" || outcome === "cancelled"
          ? "idle"
          : "error";

    // [S1-19] 읽기 이후에 커밋된 pause/terminate 는 이 정착 쓰기로 덮어쓰지 않는다(원자적 조건).
    //   pending_approval 은 오늘 동작(덮어씀)을 유지한다. 0행 갱신은 live event 도 없다.
    const updated = await db
      .update(agents)
      .set({
        status: nextStatus,
        lastHeartbeatAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(agents.id, agentId), not(inArray(agents.status, [...AGENT_FINALIZE_WRITE_PROTECTED_STATUSES]))))
      .returning()
      .then((rows) => rows[0] ?? null);

    if (updated) {
      publishLiveEvent({
        companyId: updated.companyId,
        type: "agent.status",
        payload: {
          agentId: updated.id,
          status: updated.status,
          lastHeartbeatAt: updated.lastHeartbeatAt
            ? new Date(updated.lastHeartbeatAt).toISOString()
            : null,
          outcome,
        },
      });
    }
  }

  return { recordOverloadBackoffRetry, countRunningRunsForAgent, finalizeAgentStatus };
}
