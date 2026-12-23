import type { ChildProcess } from "node:child_process";
import { eq } from "drizzle-orm";
import { heartbeatRuns } from "@paperwork/db";
import { terminateChildProcessWithEscalation } from "@paperwork/adapter-utils/child-process-termination";
import { logger } from "../middleware/logger.js";
import { runningProcesses } from "../adapters/index.js";
import { parseObject } from "../adapters/utils.js";
import type { HeartbeatOrphanReaperDeps } from "./heartbeat-orphan-reaper.js";
import {
  resolveAdapterFallbackConfig,
  resolveAdapterFallbackThinking,
  selectNextAdapterFallbackEntry,
  shouldQueueRunFailureAdapterFallback,
} from "./heartbeat-adapter-fallback.js";
import {
  HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE,
  shouldBlockDevinLocalFallbackCandidate,
} from "./heartbeat-adapter-routing.js";
import { adapterFallbackEligibility } from "./heartbeat-fallback-eligibility.js";
import { fireWikiRecord } from "./heartbeat-failure-wiki.js";
import { readNonEmptyString, resolveAdapterFallbackAttempt } from "./heartbeat-run-context.js";
import { isTerminalHeartbeatRunStatus } from "./heartbeat-run-status.js";
import { publishLiveEvent } from "./live-events.js";
import { buildProviderUnavailableTargetKey } from "./provider-unavailable.js";
import { globalUsageLimitGate } from "./usage-limit-gate.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = NonNullable<Awaited<ReturnType<HeartbeatOrphanReaperDeps["getAgent"]>>>;

async function enqueueStaleTimeoutFallback(
  deps: HeartbeatOrphanReaperDeps,
  timedOutRun: HeartbeatRunRow,
  agent: AgentRow | null,
  now: Date,
) {
  const eligibility = adapterFallbackEligibility("execution_stale_timeout");
  if (!agent || !eligibility.eligible) return null;
  const fallback = resolveAdapterFallbackConfig(agent.adapterConfig);
  const currentFallbackAttempt = resolveAdapterFallbackAttempt(timedOutRun.contextSnapshot);
  if (!fallback || !fallback.automatic || currentFallbackAttempt >= fallback.maxAttempts) return null;

  const successors = await deps.db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.retryOfRunId, timedOutRun.id))
    .limit(1);
  if (successors.length > 0) return null;

  const selected = selectNextAdapterFallbackEntry({
    fallback,
    currentAttempt: currentFallbackAttempt,
    defaultAdapterType: agent.adapterType,
    defaultCommand: readNonEmptyString(parseObject(agent.adapterConfig).command) ?? undefined,
    // [PROVIDER-OUTAGE-FAILOVER rework r2] provider-less 후보도 실제 실행 키(entry ?? config)로
    //   조회한다 — 클레임/실패 폴백 호출부와 같은 규칙(나머지 두 호출부는 r1 에서 수정됨).
    isCandidateBlocked: (candidate) =>
      globalUsageLimitGate.isBlocked(buildProviderUnavailableTargetKey({
        adapterType: candidate.adapterType,
        entry: { provider: candidate.provider, model: candidate.model },
        config: parseObject(agent.adapterConfig),
      })).blocked ||
      (candidate.adapterType === HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE &&
        shouldBlockDevinLocalFallbackCandidate(timedOutRun.contextSnapshot)),
  });
  if (!selected) return null;
  if (!shouldQueueRunFailureAdapterFallback({
    run: timedOutRun,
    fallback: {
      command: selected.resolvedCommand ?? "",
      provider: selected.entry.provider,
      model: selected.entry.model,
      maxAttempts: fallback.maxAttempts,
    },
  })) return null;

  return deps.enqueueAdapterFallbackRun(deps.retryEnqueueDeps, timedOutRun, agent, now, {
    fallbackCommand: selected.resolvedCommand,
    fallbackProvider: selected.entry.provider,
    fallbackModel: selected.entry.model,
    fallbackThinking: selected.entry.thinking ?? resolveAdapterFallbackThinking(fallback, currentFallbackAttempt + 1),
    ...(selected.resolvedAdapterType !== agent.adapterType ? { fallbackAdapterType: selected.resolvedAdapterType } : {}),
    fallbackCandidateIndex: selected.candidateIndex,
    fallbackReason: "execution_stale_timeout",
  });
}

export async function recoverExecutionStaleTimeoutRun(deps: HeartbeatOrphanReaperDeps, input: {
  run: HeartbeatRunRow;
  now: Date;
  activeExecutionTimeoutMs: number;
  hasActiveExecution: boolean;
  trackedProcess: { child: ChildProcess; graceSec: number } | null;
  staleBudget: { timeoutMs: number; instruction?: { id: string } | null };
}): Promise<{ reaped: boolean }> {
  const { run, now, activeExecutionTimeoutMs, hasActiveExecution, trackedProcess, staleBudget } = input;
  if (trackedProcess) {
    terminateChildProcessWithEscalation(trackedProcess.child, trackedProcess.graceSec);
    runningProcesses.delete(run.id);
  }

  const timeoutMessage = `Heartbeat execution exceeded ${Math.round(staleBudget.timeoutMs / 1000)}s without reaching a terminal state${staleBudget.instruction ? `; operatorInstructionId=${staleBudget.instruction.id}` : ""}`;
  const timedOutRun = await deps.setRunStatus(run.id, "timed_out", {
    error: timeoutMessage,
    errorCode: "execution_stale_timeout",
    finishedAt: now,
  }, { expectedStatuses: ["running"], deferLiveEvent: true });
  let fallbackRun: HeartbeatRunRow | null = null;
  let publishedStatus = false;
  const publishOnce = () => {
    if (publishedStatus || !timedOutRun) return;
    publishedStatus = true;
    const fallbackScheduled = Boolean(fallbackRun);
    deps.publishHeartbeatRunStatus(publishLiveEvent, timedOutRun, {
      willRetry: fallbackScheduled,
      fallbackScheduled,
    });
  };
  let reaped = false;
  try {
    await deps.setWakeupStatus(run.wakeupRequestId, "timed_out", {
      finishedAt: now,
      error: timeoutMessage,
    });
    if (timedOutRun) {
      await deps.appendRunEvent(timedOutRun, await deps.nextRunEventSeq(timedOutRun.id), {
        eventType: "lifecycle",
        stream: "system",
        level: "error",
        message: timeoutMessage,
        payload: {
          activeExecution: hasActiveExecution,
          trackedProcess: Boolean(trackedProcess),
          activeExecutionTimeoutMs,
          ...(staleBudget.instruction ? { operatorInstructionId: staleBudget.instruction.id, effectiveActiveExecutionTimeoutMs: staleBudget.timeoutMs } : {}),
        },
      });
      // [recovery liveness hardening] per-run isolation: 이 run 의 terminal 처리(release,
      // finalize, startNext) 중 어느 단계가 실패/정지해도 전체 sweep 과 recovery lane 을
      // 중단시키지 않고 다음 run 으로 진행한다.
      try {
        const agent = await deps.getAgent(run.agentId);
        fallbackRun = await enqueueStaleTimeoutFallback(deps, timedOutRun, agent, now);
        publishOnce();
        if (fallbackRun) {
          await deps.appendRunEvent(timedOutRun, await deps.nextRunEventSeq(timedOutRun.id), {
            eventType: "lifecycle",
            stream: "system",
            level: "warn",
            message: `${timeoutMessage}; queued adapter fallback ${fallbackRun.id}`,
            payload: { fallbackRunId: fallbackRun.id },
          });
        } else {
          await deps.releaseIssueExecutionAndPromote(timedOutRun, { skipLocked: true });
          const terminalRun = await deps.getRun(timedOutRun.id);
          if (terminalRun && isTerminalHeartbeatRunStatus(terminalRun.status)) {
            await deps.settleHeartbeatAfterExecution(deps.db, terminalRun, now);
          }
        }
        await deps.finalizeAgentStatus(run.agentId, "timed_out");
        await deps.startNextQueuedRunForAgent(run.agentId);
        reaped = true;
      } catch (err) {
        logger.warn({ err, runId: run.id }, "failed to finalize timed-out run; continuing sweep");
      }
    }
  } finally {
    publishOnce();
  }
  // Agent self-learning wiki (Phase 1): execution stale(hang) 패턴 기록 (non-blocking).
  fireWikiRecord(deps.wikiSvc, {
    companyId: run.companyId,
    agentId: run.agentId,
    missionId: null,
    pattern: "execution stale (hang)",
    cause: "어댑터 실행이 타임아웃(activeExecutionTimeout) 전에 종단 상태에 도달하지 못해 hang으로 판정됨.",
    solution: "API_TIMEOUT(10분)과 idle 점검. 장기 실행 명령은 타임아웃/백그라운드 분리. 자식이 stdout을 닫지 않고 누수하는지 확인.",
    errorCode: "execution_stale_timeout",
  }, run.id);
  return { reaped };
}
