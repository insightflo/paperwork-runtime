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
import type { Db } from "@paperwork/db";
import { withTxTimeout } from "@paperwork/db";
import { agentWakeupRequests, agents, heartbeatRuns, issues } from "@paperwork/db";
import { retryContext, stripTurnBudgetContinuationContext } from "./heartbeat-retry-context.js";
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
import {
  type AdapterFallbackEntry,
  resolveAdapterFallbackConfig,
  resolveAdapterFallbackThinking,
  selectNextAdapterFallbackEntry,
} from "./heartbeat-adapter-fallback.js";
import { HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE, shouldBlockDevinLocalFallbackCandidate } from "./heartbeat-adapter-routing.js";
import { SUBSTITUTION_OVERLAY_KEYS } from "./heartbeat-blocked-primary.js";
import { buildProviderUnavailableTargetKey } from "./provider-unavailable.js";
import { globalUsageLimitGate } from "./usage-limit-gate.js";

import type { HeartbeatRetryEnqueueDeps } from "./heartbeat-retry-enqueue.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

type AdapterFallbackEnqueueInput = {
  // 폴백 실행 명령. 빈 값/생략 시 컨텍스트에 아예 넣지 않는다(동일 어댑터 provider/model 폴백 지원).
  fallbackCommand?: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  fallbackThinking?: string;
  // 순차 폴백 체인에서 선택된 후보의 어댑터 타입과 체인 색인(기본 어댑터와 같으면 생략 가능).
  fallbackAdapterType?: string;
  fallbackCandidateIndex?: number;
  fallbackReason: string;
};

/**
 * [PROVIDER-OUTAGE-FAILOVER rework r4 rows 10/10b] 후보를 명시하지 않는 호출부(orphan reaper/shutdown
 * interrupt/heartbeat adapter_failed 경로 — order 체인 config 에서 command 만 넘기고 provider/model
 * 은 비어 있음)는 부모가 쓴 시도 횟수에 이어 selectNextAdapterFallbackEntry 로 다음 healthy 후보를
 * 받는다(heartbeat-failure-fallback.ts 와 같은 블록/devin 규칙). 남은 후보가 모두 차단이면
 * order[min(시도, len-1)] 을 target 해 클레임 시 대기시키고 1차로 조용히 돌아가지 않는다.
 * 후보를 명시한 호출부(실패 경로/stale timeout/devin routing recovery)와 automatic off·legacy
 * command-only config 은 오늘 동작 그대로다. [r4 round-3] 선택 후보가 command 로 해석되지 않으면
 * 호출부의 fallbackCommand 도 버린다(다른 어댑터의 바이너리 유지 금지).
 */
function resolveEnqueueFallbackInput(
  run: HeartbeatRunRow,
  agent: AgentRow,
  contextSnapshot: Record<string, unknown>,
  fallbackAttempt: number,
  input: AdapterFallbackEnqueueInput,
): AdapterFallbackEnqueueInput {
  const fb = resolveAdapterFallbackConfig(agent.adapterConfig);
  const namesNoCandidate = input.fallbackCandidateIndex === undefined && input.fallbackAdapterType === undefined
    && input.fallbackProvider === undefined && input.fallbackModel === undefined;
  if (!fb || fb.order.length === 0 || !fb.automatic || !namesNoCandidate) return input;
  const agentConfig = parseObject(agent.adapterConfig);
  const currentAttempt = resolveAdapterFallbackAttempt(contextSnapshot);
  const selected = selectNextAdapterFallbackEntry({
    fallback: fb, currentAttempt, defaultAdapterType: agent.adapterType,
    defaultCommand: readNonEmptyString(agentConfig.command) ?? undefined,
    isCandidateBlocked: (candidate) =>
      globalUsageLimitGate.isBlocked(buildProviderUnavailableTargetKey({
        adapterType: candidate.adapterType,
        entry: { provider: candidate.provider, model: candidate.model },
        config: agentConfig,
      })).blocked
      || (candidate.adapterType === HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE && shouldBlockDevinLocalFallbackCandidate(run.contextSnapshot)),
  });
  const fallbackIndex = Math.min(currentAttempt, fb.order.length - 1);
  const fallbackEntry = fb.order[fallbackIndex];
  const fallbackAdapterType = fallbackEntry.adapterType ?? agent.adapterType;
  const isCrossAdapter = fallbackAdapterType !== agent.adapterType;
  const fallbackCommand = fallbackEntry.command ?? (isCrossAdapter ? (fb.command || undefined) : (fb.command || (readNonEmptyString(agentConfig.command) ?? undefined)));
  const target: { entry: AdapterFallbackEntry; candidateIndex: number; resolvedCommand?: string; resolvedAdapterType: string } =
    selected ?? { entry: fallbackEntry, candidateIndex: fallbackIndex, resolvedAdapterType: fallbackAdapterType, ...(fallbackCommand ? { resolvedCommand: fallbackCommand } : {}) };
  return {
    ...input,
    fallbackCommand: target.resolvedCommand,
    fallbackProvider: target.entry.provider,
    fallbackModel: target.entry.model,
    fallbackThinking: target.entry.thinking ?? resolveAdapterFallbackThinking(fb, fallbackAttempt),
    fallbackAdapterType: target.resolvedAdapterType !== agent.adapterType ? target.resolvedAdapterType : undefined,
    fallbackCandidateIndex: target.candidateIndex,
  };
}

export async function enqueueAdapterFallbackRun(
  deps: HeartbeatRetryEnqueueDeps,
  run: HeartbeatRunRow,
  agent: AgentRow,
  now: Date,
  input: AdapterFallbackEnqueueInput,
) {
  const contextSnapshot = parseObject(run.contextSnapshot);
  const issueId = run.issueId ?? readNonEmptyString(contextSnapshot.issueId);
  const { missionId: fallbackMissionId, workflowRunId: fallbackWorkflowRunId, stepId: fallbackStepId } =
    await retryContext(deps.db, run.companyId, issueId, contextSnapshot);

  const fallbackAttempt = resolveAdapterFallbackAttempt(contextSnapshot) + 1;
  const resolvedInput = resolveEnqueueFallbackInput(run, agent, contextSnapshot, fallbackAttempt, input);
  const inheritedContextSnapshot = stripTurnBudgetContinuationContext(contextSnapshot);
  delete inheritedContextSnapshot[EXECUTION_TARGET_CONTEXT_KEY];
  // [PROVIDER-OUTAGE-FAILOVER rework r4 row 10] 부모(대체 실행 중이던 run)의 substitution 스탬프와
  //   폴백 오버레이 필드를 모두 벗겨낸다 — 후계는 선택된 후보 위의 진짜 adapter_fallback 런이 되고
  //   (자기 target 에서 판정, 1차로 재회전하지 않는다) 시도 횟수만 maxAttempts 한 이어받는다.
  for (const key of SUBSTITUTION_OVERLAY_KEYS) delete inheritedContextSnapshot[key];
  // [rework r4 row 14] providerBackoff 계약의 parentRunId 는 조부모 id 라 후계의 retryOfRunId 와
  //   영원히 불일치해 claim gate 가 "invalid" 로 막힌다 — 후계 컨텍스트에서 제거한다.
  delete inheritedContextSnapshot.providerBackoff;
  const fallbackContextSnapshot = {
    ...inheritedContextSnapshot,
    ...(issueId ? { issueId } : {}),
    ...(fallbackMissionId ? { missionId: fallbackMissionId } : {}),
    ...(fallbackWorkflowRunId ? { workflowRunId: fallbackWorkflowRunId } : {}),
    ...(fallbackStepId ? { workflowStepId: fallbackStepId, stepId: fallbackStepId } : {}),
    retryOfRunId: run.id,
    fallbackOfRunId: run.id,
    fallbackReason: resolvedInput.fallbackReason,
    fallbackAttempt,
    ...(resolvedInput.fallbackCommand ? { fallbackCommand: resolvedInput.fallbackCommand } : {}),
    ...(resolvedInput.fallbackProvider ? { fallbackProvider: resolvedInput.fallbackProvider } : {}),
    ...(resolvedInput.fallbackModel ? { fallbackModel: resolvedInput.fallbackModel } : {}),
    ...(resolvedInput.fallbackThinking ? { fallbackThinking: resolvedInput.fallbackThinking } : {}),
    ...(resolvedInput.fallbackAdapterType ? { fallbackAdapterType: resolvedInput.fallbackAdapterType } : {}),
    ...(typeof resolvedInput.fallbackCandidateIndex === "number" ? { fallbackCandidateIndex: resolvedInput.fallbackCandidateIndex } : {}),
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
      fallbackReason: resolvedInput.fallbackReason,
      fallbackAttempt,
      ...(resolvedInput.fallbackAdapterType ? { fallbackAdapterType: resolvedInput.fallbackAdapterType } : {}),
      ...(typeof resolvedInput.fallbackCandidateIndex === "number" ? { fallbackCandidateIndex: resolvedInput.fallbackCandidateIndex } : {}),
    },
  });

  return queued;
}
