// server/src/services/heartbeat-adapter-fallback-enqueue.ts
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
import type { Db } from "@paperclipai/db";
import { withTxTimeout } from "@paperclipai/db";
import { agentWakeupRequests, agents, heartbeatRuns, issues } from "@paperclipai/db";
import {
  TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY,
  type TurnBudgetContinuationCheckpoint,
} from "@paperclipai/adapter-utils";
import {
  TURN_BUDGET_CONTINUATION_ADMISSION_KEY,
  TURN_BUDGET_CONTINUATION_COUNT_KEY,
  TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY,
  retryContext,
  turnBudgetContinuationCount,
} from "./heartbeat-retry-context.js";
import { retryWorkflowIdentity } from "./heartbeat-finalization/producer-identity.js";
import { insertWorkflowWakeRequest } from "./heartbeat-workflow-wake.js";
import { parseObject } from "../adapters/utils.js";
import { publishLiveEvent } from "./live-events.js";
import { resolveNextDispatchGeneration } from "./effect-envelope.js";
import { maybeTransferHeartbeatAuthorityToChild } from "./heartbeat-finalization/authority-transfer.js";
import {
  deriveTaskKey,
  normalizeAgentNameKey,
  readNonEmptyString,
  resolveAdapterFallbackAttempt,
} from "./heartbeat-run-context.js";
import { EXECUTION_TARGET_CONTEXT_KEY } from "./heartbeat-fallback-eligibility.js";

import type { HeartbeatRetryEnqueueDeps } from "./heartbeat-retry-enqueue.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

export async function enqueueAdapterFallbackRun(
  deps: HeartbeatRetryEnqueueDeps,
  run: HeartbeatRunRow,
  agent: AgentRow,
  now: Date,
  input: {
    // 폴백 실행 명령. 빈 값/생략 시 컨텍스트에 아예 넣지 않는다(동일 어댑터 provider/model 폴백 지원).
    fallbackCommand?: string;
    fallbackProvider?: string;
    fallbackModel?: string;
    fallbackThinking?: string;
    // 순차 폴백 체인에서 선택된 후보의 어댑터 타입과 체인 색인(기본 어댑터와 같으면 생략 가능).
    fallbackAdapterType?: string;
    fallbackCandidateIndex?: number;
    fallbackReason: string;
  },
) {
  const contextSnapshot = parseObject(run.contextSnapshot);
  const issueId = run.issueId ?? readNonEmptyString(contextSnapshot.issueId);
  const { missionId: fallbackMissionId, workflowRunId: fallbackWorkflowRunId, stepId: fallbackStepId } =
    await retryContext(deps.db, run.companyId, issueId, contextSnapshot);

  const fallbackAttempt = resolveAdapterFallbackAttempt(contextSnapshot) + 1;
  const inheritedContextSnapshot = { ...contextSnapshot };
  delete inheritedContextSnapshot[EXECUTION_TARGET_CONTEXT_KEY];
  delete inheritedContextSnapshot[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY];
  delete inheritedContextSnapshot[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY];
  delete inheritedContextSnapshot[TURN_BUDGET_CONTINUATION_COUNT_KEY];
  delete inheritedContextSnapshot[TURN_BUDGET_CONTINUATION_ADMISSION_KEY];
  const fallbackContextSnapshot = {
    ...inheritedContextSnapshot,
    ...(issueId ? { issueId } : {}),
    ...(fallbackMissionId ? { missionId: fallbackMissionId } : {}),
    ...(fallbackWorkflowRunId ? { workflowRunId: fallbackWorkflowRunId } : {}),
    ...(fallbackStepId ? { workflowStepId: fallbackStepId, stepId: fallbackStepId } : {}),
    retryOfRunId: run.id,
    fallbackOfRunId: run.id,
    fallbackReason: input.fallbackReason,
    fallbackAttempt,
    ...(input.fallbackCommand ? { fallbackCommand: input.fallbackCommand } : {}),
    ...(input.fallbackProvider ? { fallbackProvider: input.fallbackProvider } : {}),
    ...(input.fallbackModel ? { fallbackModel: input.fallbackModel } : {}),
    ...(input.fallbackThinking ? { fallbackThinking: input.fallbackThinking } : {}),
    ...(input.fallbackAdapterType ? { fallbackAdapterType: input.fallbackAdapterType } : {}),
    ...(typeof input.fallbackCandidateIndex === "number" ? { fallbackCandidateIndex: input.fallbackCandidateIndex } : {}),
    wakeReason: "adapter_fallback",
  };
  const taskKey = deriveTaskKey(fallbackContextSnapshot, null);
  const sessionBefore = await deps.resolveSessionBeforeForWakeup(agent, taskKey, {
    missionId: fallbackMissionId,
  });

  const queued = await withTxTimeout(deps.db, async (tx) => {
    const wakeupRequest = await insertWorkflowWakeRequest(tx as unknown as Db, {
        companyId: run.companyId,
        agentId: run.agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "adapter_fallback",
        payload: {
          ...(issueId ? { issueId } : {}),
          fallbackOfRunId: run.id,
          fallbackReason: input.fallbackReason,
        },
        status: "queued",
        requestedByActorType: "system",
        requestedByActorId: null,
        requestKind: "adapter_fallback",
        issueId: issueId ?? null,
        missionId: fallbackMissionId ?? null,
        ...await retryWorkflowIdentity(tx as unknown as Db, run),
        updatedAt: now,
      }, run.id).then((rows) => rows[0]);

    const fallbackRun = await tx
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
          ...fallbackContextSnapshot,
          dispatchGeneration: await resolveNextDispatchGeneration(tx as unknown as Db, {
            agentId: run.agentId,
            issueId,
            taskKey,
          }),
        },
        sessionIdBefore: sessionBefore,
        retryOfRunId: run.id,
        processLossRetryCount: run.processLossRetryCount ?? 0,
        updatedAt: now,
      })
      .returning()
      .then((rows) => rows[0]);

    await tx
      .update(agentWakeupRequests)
      .set({
        runId: fallbackRun.id,
        updatedAt: now,
      })
      .where(eq(agentWakeupRequests.id, wakeupRequest.id));
    await maybeTransferHeartbeatAuthorityToChild(tx, {
      parent: run,
      childRunId: fallbackRun.id,
      childWakeupRequestId: wakeupRequest.id,
      now,
      reason: "adapter_fallback",
    });

    if (issueId) {
      await tx
        .update(issues)
        .set({
          executionRunId: fallbackRun.id,
          executionAgentNameKey: normalizeAgentNameKey(agent.name),
          executionLockedAt: now,
          updatedAt: now,
        })
        .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId), eq(issues.executionRunId, run.id)));
    }

    return tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fallbackRun.id)).then(rows => rows[0]!);
  });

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
    message: "Queued adapter fallback after primary adapter retry was exhausted",
    payload: {
      fallbackOfRunId: run.id,
      fallbackReason: input.fallbackReason,
      fallbackAttempt,
      ...(input.fallbackAdapterType ? { fallbackAdapterType: input.fallbackAdapterType } : {}),
      ...(typeof input.fallbackCandidateIndex === "number" ? { fallbackCandidateIndex: input.fallbackCandidateIndex } : {}),
    },
  });

  return queued;
}
