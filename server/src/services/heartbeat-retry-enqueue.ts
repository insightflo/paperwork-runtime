// server/src/services/heartbeat-retry-enqueue.ts
//
// [파일 목적] heartbeat.ts 에서 기계적 추출된 재디스패치 enqueue 함수군 — 동작 무변경.
//   - enqueueProcessLossRetry: 프로세스 상실(또는 일시 adapter 실패) 확정 런의 후계 재시도 런 등록.
//   - enqueueAdapterFallbackRun: 1차 adapter 재시도 소진 후 폴백 명령으로 후계 런 등록.
//   heartbeat.ts 의 클로저(db/resolveSessionBeforeForWakeup/appendRunEvent)는 deps 로 주입받고,
//   나머지 의존성(parseObject/publishLiveEvent/withTxTimeout/resolveNextDispatchGeneration 등)은 직접 import.
//
// [불변식]
//   - 후계 런은 withTxTimeout 트랜잭션 안에서 wakeup 요청 → 런 등록 → wakeup 갱신 →
//     (V1 게이트 시) 자식 권한 이관 → 이슈 실행락 재지정까지 원자적으로 등록된다(부분 등록 금지).
//   - dispatchGeneration 은 같은 트랜잭션에서 resolveNextDispatchGeneration 으로 스탬프한다(세대 계약).
//   - 이 함수들은 새 런을 등록만 한다 — 실행 촉발(startNextQueuedRunForAgent)은 호출자 책임.
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { withTxTimeout } from "@paperwork/db";
import { agentWakeupRequests, agents, heartbeatRuns, issues } from "@paperwork/db";
import { TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY, type TurnBudgetContinuationCheckpoint } from "@paperwork/adapter-utils";
import { TURN_BUDGET_CONTINUATION_COUNT_KEY, TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY, retryContext, stripTurnBudgetContinuationContext, turnBudgetContinuationCount } from "./heartbeat-retry-context.js";
import { TURN_BUDGET_CONTINUATION_FALLBACK_RUN_ID_KEY, isValidAdapterFallbackRetryRun } from "./heartbeat-adapter-fallback.js";
import { stripPrivateMemoryFromContextSnapshot } from "./heartbeat-agent-memory-context.js";
import { retryWorkflowIdentity } from "./heartbeat-finalization/producer-identity.js";
import { lockContinuationAdmissionScope, readTurnBudgetContinuationDisposition, writeAdmittedContinuationDisposition } from "./heartbeat-turn-budget-replay.js";
import { shouldSkipRetryForTerminalIssueInTx, type RetryEnqueueKind } from "./heartbeat-retry-terminal-guard.js";
import { insertWorkflowWakeRequest } from "./heartbeat-workflow-wake.js";
import { readProviderBackoffContract, type ProviderBackoffContract } from "./heartbeat-overload-backoff.js";
import { parseObject } from "../adapters/utils.js";
import { publishLiveEvent } from "./live-events.js";
import { resolveNextDispatchGeneration } from "./effect-envelope.js";
import { maybeTransferHeartbeatAuthorityToChild } from "./heartbeat-finalization/authority-transfer.js";
import { deriveTaskKey, normalizeAgentNameKey, readNonEmptyString } from "./heartbeat-run-context.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

export type HeartbeatRetryEnqueueDeps = {
  readonly db: Db;
  readonly resolveSessionBeforeForWakeup: (
    agent: AgentRow,
    taskKey: string | null,
    opts?: { missionId?: string | null },
  ) => Promise<string | null>;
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
  ) => Promise<unknown>;
};

export async function enqueueProcessLossRetry(
  deps: HeartbeatRetryEnqueueDeps,
  run: HeartbeatRunRow,
  agent: AgentRow,
  now: Date,
  opts?: {
    kind?: RetryEnqueueKind;
    checkpoint?: TurnBudgetContinuationCheckpoint | null;
    providerBackoff?: ProviderBackoffContract;
  },
) {
  const kind = opts?.kind ?? "process_lost";
  const retryWakeReason = kind === "turn_budget_continuation" || kind === "adapter_failed_transient"
    ? "adapter_failed_retry"
    : "process_lost_retry";
  const retryReasonValue = kind === "turn_budget_continuation"
    ? "turn_budget_exceeded"
    : kind === "adapter_failed_transient"
      ? "adapter_failed"
      : "process_lost";
  const contextSnapshot = parseObject(run.contextSnapshot);
  const parentTurnBudgetContinuationCount = turnBudgetContinuationCount(contextSnapshot);
  if (kind === "turn_budget_continuation" && parentTurnBudgetContinuationCount >= 1) {
    throw new Error("turn_budget_continuation_retry_exhausted");
  }
  const issueId = run.issueId ?? readNonEmptyString(contextSnapshot.issueId);
  const { missionId: retryMissionId, workflowRunId: retryWorkflowRunId, stepId: retryStepId } =
    await retryContext(deps.db, run.companyId, issueId, contextSnapshot);
  const taskKey = deriveTaskKey(contextSnapshot, null);
  const sessionBefore = kind === "turn_budget_continuation"
    ? opts?.checkpoint?.sessionId ?? null
    : await deps.resolveSessionBeforeForWakeup(agent, taskKey, {
        missionId: retryMissionId,
      });
  if (kind === "turn_budget_continuation" && !readNonEmptyString(sessionBefore)) {
    throw new Error("turn_budget_continuation_missing_session_checkpoint");
  }
  const retryIdentity = await retryWorkflowIdentity(deps.db, run);
  let providerBackoff: ProviderBackoffContract | null = null;
  if (opts?.providerBackoff) {
    const validated = readProviderBackoffContract({ providerBackoff: opts.providerBackoff }, run.id);
    if (validated.kind !== "valid") throw new Error("provider_backoff_contract_invalid");
    providerBackoff = validated.contract;
  }
  const inheritedContextSnapshot = stripPrivateMemoryFromContextSnapshot(kind === "turn_budget_continuation"
    ? { ...contextSnapshot }
    : stripTurnBudgetContinuationContext(contextSnapshot, { preserveCount: true }));
  delete inheritedContextSnapshot.providerBackoff;
  const retryContextSnapshot = {
    ...inheritedContextSnapshot,
    ...(issueId ? { issueId } : {}),
    ...(retryMissionId ? { missionId: retryMissionId } : {}),
    ...(retryWorkflowRunId ? { workflowRunId: retryWorkflowRunId } : {}),
    ...(retryStepId ? { workflowStepId: retryStepId, stepId: retryStepId } : {}),
    retryOfRunId: run.id,
    wakeReason: retryWakeReason,
    retryReason: retryReasonValue,
    ...(providerBackoff ? { providerBackoff } : {}),
    ...(kind === "turn_budget_continuation"
      ? {
          [TURN_BUDGET_CONTINUATION_COUNT_KEY]: parentTurnBudgetContinuationCount + 1,
          [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: run.id,
          [TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]: opts?.checkpoint ?? null,
          [TURN_BUDGET_CONTINUATION_FALLBACK_RUN_ID_KEY]: isValidAdapterFallbackRetryRun({ run, context: contextSnapshot }) ? run.id : null,
        }
      : {}),
  };

  const txOutcome = await withTxTimeout(deps.db, async (tx) => {
    const continuationState: {
      parentLock: { locked: HeartbeatRunRow | null; lockedContext: Record<string, unknown> } | null;
      replay: { outcome: "blocked" } | { outcome: "admitted"; childRunId: string } | null;
    } = { parentLock: null, replay: null };
    if (kind === "turn_budget_continuation") {
      await lockContinuationAdmissionScope(tx as unknown as Db, {
        companyId: run.companyId,
        missionId: retryMissionId,
        issueId,
      });
    }
    if (await shouldSkipRetryForTerminalIssueInTx(tx as unknown as Db, {
      kind, companyId: run.companyId, issueId, missionId: retryMissionId ?? null,
      workflowRunId: retryWorkflowRunId ?? null,
      workflowStepRunId: readNonEmptyString("workflowStepRunId" in retryIdentity ? retryIdentity.workflowStepRunId : null),
      retryOfRunId: run.id, missionAlreadyFenced: kind === "turn_budget_continuation",
    })) {
      return { row: null, fresh: false };
    }
    const wakeupRequest = await insertWorkflowWakeRequest(tx as unknown as Db, {
        companyId: run.companyId,
        agentId: run.agentId,
        source: "automation",
        triggerDetail: "system",
        reason: retryWakeReason,
        payload: {
          ...(issueId ? { issueId } : {}),
          retryOfRunId: run.id,
        },
        status: "queued",
        requestedByActorType: "system",
        requestedByActorId: null,
        requestKind: retryWakeReason,
        issueId: issueId ?? null,
        missionId: retryMissionId ?? null,
        workflowRunId: retryWorkflowRunId ?? null,
        ...retryIdentity,
        updatedAt: now,
      }, run.id, kind === "turn_budget_continuation" ? {
        parentLockMode: "update",
        beforeInsert: async (_tx, parent) => {
          const lockedContext = parseObject(parent?.contextSnapshot);
          continuationState.parentLock = { locked: parent, lockedContext };
          const disposition = readTurnBudgetContinuationDisposition(lockedContext);
          if (disposition?.outcome === "blocked") {
            continuationState.replay = { outcome: "blocked" };
            return false;
          }
          if (disposition?.outcome === "admitted" && disposition.childRunId) {
            continuationState.replay = { outcome: "admitted", childRunId: disposition.childRunId };
            return false;
          }
          return true;
        },
      } : undefined).then((rows) => rows[0]);

      if (!wakeupRequest) {
        if (continuationState.replay?.outcome === "blocked") return { row: null, fresh: false };
        if (continuationState.replay?.outcome === "admitted") {
          const existingChild = await tx.select().from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, continuationState.replay.childRunId)).then((rows) => rows[0] ?? null);
          if (existingChild) return { row: existingChild, fresh: false };
        }
        throw new Error("retry_wakeup_insert_missing");
      }

      const retryRun = await tx
        .insert(heartbeatRuns)
        .values({
          companyId: run.companyId,
          agentId: run.agentId,
          issueId,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "queued",
        wakeupRequestId: wakeupRequest.id,
        contextSnapshot: {
          ...retryContextSnapshot,
          dispatchGeneration: await resolveNextDispatchGeneration(tx as unknown as Db, {
            agentId: run.agentId,
            issueId,
            taskKey,
          }),
        },
        sessionIdBefore: sessionBefore,
        retryOfRunId: run.id,
        processLossRetryCount: (run.processLossRetryCount ?? 0) + 1,
        updatedAt: now,
      })
      .returning()
      .then((rows) => rows[0]);

    await tx
      .update(agentWakeupRequests)
      .set({
        runId: retryRun.id,
        updatedAt: now,
      })
      .where(eq(agentWakeupRequests.id, wakeupRequest.id));
    await maybeTransferHeartbeatAuthorityToChild(tx, {
      parent: run,
      childRunId: retryRun.id,
      childWakeupRequestId: wakeupRequest.id,
      now,
      reason: retryWakeReason,
    });

    if (issueId) {
      await tx
        .update(issues)
        .set({
          executionRunId: retryRun.id,
          executionAgentNameKey: normalizeAgentNameKey(agent.name),
          executionLockedAt: now,
          updatedAt: now,
        })
        .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId), eq(issues.executionRunId, run.id)));
    }

    if (kind === "turn_budget_continuation" && continuationState.parentLock?.locked) {
      await writeAdmittedContinuationDisposition(tx as unknown as Db, {
        parentRunId: run.id,
        parentContext: continuationState.parentLock.lockedContext,
        cause: "turn_budget_resume",
        checkpoint: sessionBefore,
        checkpointSnapshot: opts?.checkpoint ?? null,
        childRunId: retryRun.id,
        now,
      });
    }
    return {
      row: await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retryRun.id)).then(rows => rows[0]!),
      fresh: true,
    };
  });

  if (!txOutcome.row) return null;
  const queued = txOutcome.row;
  if (!txOutcome.fresh) return queued;

  publishLiveEvent({
    companyId: queued.companyId,
    type: "heartbeat.run.queued",
    payload: {
      runId: queued.id,
      agentId: queued.agentId,
      invocationSource: queued.invocationSource,
      triggerDetail: queued.triggerDetail,
      wakeupRequestId: queued.wakeupRequestId,
    },
  });

  await deps.appendRunEvent(queued, 1, {
    eventType: "lifecycle",
    stream: "system",
    level: "warn",
    message: kind === "turn_budget_continuation"
      ? "Queued one session-resume continuation after turn budget exhaustion"
      : kind === "adapter_failed_transient"
        ? "Queued automatic retry after transient adapter failure"
        : "Queued automatic retry after orphaned child process was confirmed dead",
    payload: {
      retryOfRunId: run.id,
    },
  });

  return queued;
}

export { enqueueAdapterFallbackRun } from "./heartbeat-adapter-fallback-enqueue.js";
