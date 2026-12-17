// server/src/services/heartbeat-shutdown-interrupt.ts
//
// [파일 목적] heartbeat.ts L772-L911(추출 시점)의 SIGTERM/SIGINT 종료 플러시 마킹 함수 —
//   동작 무변경 기계적 추출(HB-4a). heartbeatService 클로저 값은 deps 로 주입받는다.
//   heartbeatService 본문 뒤쪽에서 정의되는 releaseIssueExecutionAndPromote 는 late-bound
//   콜백으로 주입해 TDZ 나 순환 import 를 만들지 않고 원래 클로저 의미를 유지한다.
//   heartbeatRuns 상태 쓰기는 포함하지 않는다(정착 상태 쓰기는 주입받은 setRunStatus 가 담당).
import { heartbeatRuns, type Db } from "@paperwork/db";
import type { agents, agentWakeupRequests } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { runningProcesses } from "../adapters/index.js";
import { parseObject } from "../adapters/utils.js";
import {
  SHUTDOWN_INTERRUPTED_ERROR_CODE,
  buildShutdownCheckpoint,
  emptyFlushSummary,
  remainingMs,
  type ShutdownFlushSummary,
} from "./shutdown-flush.js";
import { resolveAdapterFallbackConfig, resolveAdapterFallbackThinking } from "./heartbeat-adapter-fallback.js";
import { resolveAdapterFallbackAttempt } from "./heartbeat-run-context.js";
import { enqueueAdapterFallbackRun, enqueueProcessLossRetry, type HeartbeatRetryEnqueueDeps } from "./heartbeat-retry-enqueue.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;

/**
 * HeartbeatShutdownInterruptDeps — heartbeatService 클로저가 보유한 상태/함수의 주입 계약.
 * releaseIssueExecutionAndPromote 는 뒤늦게 정의되는 전방 참조라 호출 시점에 늦게 바인딩한다(정의 순서와 무관하게 TDZ 없음).
 */
export type HeartbeatShutdownInterruptDeps = {
  readonly db: Db;
  readonly getRun: (runId: string) => Promise<HeartbeatRunRow | null>;
  readonly getAgent: (agentId: string) => Promise<typeof agents.$inferSelect | null>;
  readonly setRunStatus: (
    runId: string,
    status: string,
    patch?: Partial<typeof heartbeatRuns.$inferInsert>,
    opts?: { expectedStatuses?: string[]; expectedRun?: HeartbeatRunRow; deferLiveEvent?: boolean },
  ) => Promise<HeartbeatRunRow | null>;
  readonly deferRunStatusPublish: (
    run: HeartbeatRunRow | null,
    getFlags: () => { autoRetryScheduled?: boolean; fallbackScheduled?: boolean },
  ) => () => void;
  readonly setWakeupStatus: (
    wakeupRequestId: string | null | undefined,
    status: string,
    patch?: Partial<typeof agentWakeupRequests.$inferInsert>,
  ) => Promise<void>;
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
  readonly nextRunEventSeq: (runId: string) => Promise<number>;
  readonly retryEnqueueDeps: HeartbeatRetryEnqueueDeps;
  readonly releaseIssueExecutionAndPromote: (
    run: HeartbeatRunRow,
    options: { readonly skipLocked?: boolean },
  ) => Promise<unknown>;
};

export function createHeartbeatShutdownInterrupt(deps: HeartbeatShutdownInterruptDeps) {
  const {
    db, getRun, getAgent, setRunStatus, deferRunStatusPublish, setWakeupStatus,
    appendRunEvent, nextRunEventSeq, retryEnqueueDeps, releaseIssueExecutionAndPromote,
  } = deps;

  // [checkpoint+graceful shutdown] SIGTERM/SIGINT 종료 플러시 — 이 프로세스가 추적 중이던 running 런을
  // 내구 마킹(failed + shutdown_interrupted)하고 process_lost 와 동일 정합의 회수(정확히 1회 재시도,
  // 소진 시 fallback/릴리즈)를 대기열에 넣는다. 마킹은 #277 CAS 경로(expectedStatuses=["running"]) —
  // 늙은 프로세스의 flush 가 새 런타임 상태를 덮어쓰지 않는다(split-brain 방지). 체크포인트 참조
  // 레코드(zod v1 strict)는 마킹과 같은 CAS 쓰기에 원자 첨부된다. 미마킹 런(데드라인 초과/오류)은
  // running 유지 → 기존 reaper 가 회수(안전 장전). 마킹 후 재시도 등록 전 죽는 창은 reaper 백스톱이 회수.
  async function markRunsShutdownInterrupted(
    runIds: string[],
    opts: { signal: "SIGINT" | "SIGTERM"; deadlineMs: number },
  ): Promise<ShutdownFlushSummary> {
    const summary = emptyFlushSummary();
    const deadlineAt = Date.now() + Math.max(0, opts.deadlineMs);
    for (const runId of runIds) {
      summary.considered += 1;
      if (remainingMs(deadlineAt) <= 0) {
        summary.skippedDeadline += 1;
        continue;
      }
      try {
        const run = await getRun(runId);
        if (!run || run.status !== "running") {
          // 이미 종단 상태면 덮어쓰지 않는다(CAS 와 동일한 펜스 의미 — 사전 검사).
          summary.fenced += 1;
          continue;
        }
        const agent = await getAgent(run.agentId);
        const retryPlanned = Boolean(agent) && (run.processLossRetryCount ?? 0) < 1;
        const interruptedAt = new Date();
        const lastPid = runningProcesses.get(runId)?.child.pid ?? run.processPid ?? null;
        const checkpoint = await buildShutdownCheckpoint({
          db,
          run,
          signal: opts.signal,
          lastPid,
          retryPlanned,
          interruptedAt,
        });
        if (!checkpoint.ok) {
          logger.warn(
            { runId, issues: checkpoint.issues },
            "shutdown flush: checkpoint record rejected by schema; marking without checkpoint attachment",
          );
        }
        const shutdownMessage = `Graceful ${opts.signal} shutdown interrupted run; last pid ${lastPid ?? "unknown"}`;
        const finalizedRun = await setRunStatus(
          run.id,
          "failed",
          {
            error: shutdownMessage,
            errorCode: SHUTDOWN_INTERRUPTED_ERROR_CODE,
            finishedAt: interruptedAt,
            ...(checkpoint.ok
              ? {
                  contextSnapshot: {
                    ...parseObject(run.contextSnapshot),
                    shutdownCheckpoint: checkpoint.checkpoint,
                  },
                }
              : {}),
          },
          { expectedStatuses: ["running"], deferLiveEvent: true },
        );
        let retriedRun: typeof heartbeatRuns.$inferSelect | null = null;
        let fallbackRun: typeof heartbeatRuns.$inferSelect | null = null;
        const publishOnce = deferRunStatusPublish(finalizedRun, () => ({ autoRetryScheduled: Boolean(retriedRun), fallbackScheduled: Boolean(fallbackRun) }));
        try {
          await setWakeupStatus(run.wakeupRequestId, "failed", {
            finishedAt: interruptedAt,
            error: shutdownMessage,
          });
          if (!finalizedRun) {
            summary.fenced += 1;
            continue;
          }
          summary.marked += 1;

          // process_lost 후처리 미터 — 재시도 의미론 동일 정합(정확히 1회, retryCount 소진 규칙 동일).
          // 종료 중이므로 finalizeAgentStatus/startNextQueuedRunForAgent(새 실행 촉발)은 하지 않는다.
          if (retryPlanned && agent) {
            retriedRun = await enqueueProcessLossRetry(retryEnqueueDeps, finalizedRun, agent, interruptedAt);
            if (retriedRun) summary.retried += 1;
          } else {
            const fallback = agent ? resolveAdapterFallbackConfig(agent.adapterConfig) : null;
            const fallbackAttempt = resolveAdapterFallbackAttempt(run.contextSnapshot);
            if (agent && fallback && fallbackAttempt < fallback.maxAttempts) {
              fallbackRun = await enqueueAdapterFallbackRun(retryEnqueueDeps, finalizedRun, agent, interruptedAt, {
                fallbackCommand: fallback.command,
                fallbackProvider: fallback.provider,
                fallbackModel: fallback.model,
                fallbackThinking: resolveAdapterFallbackThinking(fallback, fallbackAttempt + 1),
                fallbackReason: SHUTDOWN_INTERRUPTED_ERROR_CODE,
              });
              if (fallbackRun) summary.fallbackQueued += 1;
            }
          }
          publishOnce();
          if (!retriedRun && !fallbackRun) {
            try {
              await releaseIssueExecutionAndPromote(finalizedRun, { skipLocked: true });
              summary.released += 1;
            } catch (err) {
              logger.warn(
                { err, runId: run.id },
                "shutdown flush: failed to release+promote run; issue lock reaper will recover",
              );
            }
          }
          await appendRunEvent(finalizedRun, await nextRunEventSeq(finalizedRun.id), {
            eventType: "lifecycle",
            stream: "system",
            level: "warn",
            message: retriedRun
              ? `${shutdownMessage}; queued retry ${retriedRun.id}`
              : fallbackRun
                ? `${shutdownMessage}; queued adapter fallback ${fallbackRun.id}`
                : shutdownMessage,
            payload: {
              ...(lastPid !== null ? { lastPid } : {}),
              ...(retriedRun ? { retryRunId: retriedRun.id } : {}),
              ...(fallbackRun ? { fallbackRunId: fallbackRun.id } : {}),
            },
          });
        } finally { publishOnce(); }
      } catch (err) {
        summary.errors += 1;
        logger.warn(
          { err, runId },
          "shutdown flush: failed to mark run; leaving run for reaper recovery",
        );
      }
    }
    summary.deadlineExceeded = summary.skippedDeadline > 0;
    if (summary.deadlineExceeded || summary.errors > 0) {
      logger.warn(
        { summary },
        "shutdown flush incomplete: unmarked runs stay running and will be recovered by the reaper",
      );
    }
    return summary;
  }

  return { markRunsShutdownInterrupted };
}
