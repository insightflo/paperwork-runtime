// server/src/services/heartbeat-finalize-linked-runs.ts
//
// [파일 목적] heartbeat.ts L788-L959(추출 시점)의 이슈 종결 연결 런 절단 finalizeLinkedRunsForIssueStatus
//   와 mission-runtime busy 고착 회수기 wrapper reapStaleBusyMissionRuntimes — 동작 무변경 기계적 추출(HB-4b).
//   heartbeatService 클로저 값(db/runningProcesses/activeRunExecutions/wikiSvc/fireWikiRecord)은 deps 로
//   주입받고, 뒤늦게 정의되는 setWakeupStatus/finalizeAgentStatus/startNextQueuedRunForAgent/enqueueWakeup 은
//   late-bound 콜백으로 주입해 TDZ 나 순환 import 를 만들지 않고 원래 클로저 의미를 유지한다.
//   heartbeatRuns 상태 쓰기(.update 1곳)는 이 파일로 그대로 이동했다(LEGACY 쵸크포인트 허용 등록).
import { heartbeatRuns, type Db, type agentWakeupRequests } from "@paperwork/db";
import { and, eq, inArray, or } from "drizzle-orm";
import type { ChildProcess } from "node:child_process";
import { logger } from "../middleware/logger.js";
import { publishLiveEvent } from "./live-events.js";
import { issueTerminalChildGraceMs, scheduleIssueTerminalChildTermination } from "./heartbeat-execution-state.js";
import { terminateRecordedProcess } from "./heartbeat-process-liveness.js";
import { terminateChildProcessWithEscalation } from "@paperwork/adapter-utils/child-process-termination";
import { publishHeartbeatRunStatus } from "./heartbeat-agent-cancellation.js";
import {
  notifyHeartbeatRunTerminalObservability,
  recordHeartbeatRunTerminalTransitionEvent,
} from "./heartbeat-queue-lifecycle.js";
import { recordHeartbeatTerminalOutcomeShadow } from "./heartbeat-finalization/shadow-writes.js";
import { maybeRecordTerminalFinalization } from "./heartbeat-finalization/shadow-terminal-hook.js";
import { releaseRuntimeServicesForRun } from "./workspace-runtime.js";
import { reapStaleBusyMissionRuntimes as reapStaleBusyMissionRuntimesCore } from "./missions/mission-runtime-manager.js";
import type { agentWikiService, RecordFailureInput } from "./agent-wiki.js";
import type { WakeupOptions } from "./heartbeat-wake-context.js";

/**
 * HeartbeatFinalizeLinkedRunsDeps — heartbeatService 클로저가 보유한 상태/함수의 주입 계약.
 * setWakeupStatus/finalizeAgentStatus/startNextQueuedRunForAgent/enqueueWakeup 은 호출 시점에 늦게
 * 바인딩하는 late-bound 콜백이다(정의 순서와 무관하게 TDZ 없음).
 */
export type HeartbeatFinalizeLinkedRunsDeps = {
  readonly db: Db;
  readonly runningProcesses: Map<string, { child: ChildProcess; graceSec: number }>;
  readonly activeRunExecutions: Set<string>;
  readonly wikiSvc: ReturnType<typeof agentWikiService>;
  readonly fireWikiRecord: (
    wiki: ReturnType<typeof agentWikiService>,
    input: RecordFailureInput,
    runIdForLog?: string,
  ) => void;
  readonly setWakeupStatus: (
    wakeupRequestId: string | null | undefined,
    status: string,
    patch?: Partial<typeof agentWakeupRequests.$inferInsert>,
  ) => Promise<void>;
  readonly finalizeAgentStatus: (
    agentId: string,
    outcome: "succeeded" | "failed" | "cancelled" | "timed_out",
  ) => Promise<void>;
  readonly startNextQueuedRunForAgent: (agentId: string) => Promise<unknown>;
  readonly enqueueWakeup: (agentId: string, opts?: WakeupOptions) => Promise<unknown>;
};

export function createHeartbeatFinalizeLinkedRuns(deps: HeartbeatFinalizeLinkedRunsDeps) {
  const {
    db, runningProcesses, activeRunExecutions, wikiSvc, fireWikiRecord,
    setWakeupStatus, finalizeAgentStatus, startNextQueuedRunForAgent, enqueueWakeup,
  } = deps;

  async function finalizeLinkedRunsForIssueStatus(input: {
    issueId: string;
    companyId: string;
    status: string;
    linkedRunIds?: Array<string | null | undefined>;
    excludeRunId?: string | null;
  }) {
    // [run honesty] issue→blocked 로 진행 중 런이 잘리는 것은 통제판 결정이지 에이전트/어댑트 결함이
    //   아니다(2026-08-19 GAZ 실측: 오너 종결 진행 중이던 리뷰 런이 failed+issue_status_blocked 로
    //   기록되어 모니터링을 오염했고, finalizeAgentStatus("failed") 가 에이전트를 error 로 마킹해
    //   오너의 재할당 판단까지 흔들었다). cancelled + errorCode 유지로 사유는 구분 가능하게 둔다.
    const issueTerminalStatus = input.status === "done"
      ? "succeeded"
      : input.status === "cancelled"
        ? "cancelled"
        : input.status === "blocked"
          ? "cancelled"
          : null;
    if (!issueTerminalStatus) {
      return { finalized: 0, runIds: [] as string[] };
    }

    const explicitRunIds = [
      ...(input.linkedRunIds ?? []),
    ].filter((runId): runId is string => typeof runId === "string" && runId.length > 0);
    const linkedRunCondition = explicitRunIds.length > 0
      ? or(eq(heartbeatRuns.issueId, input.issueId), inArray(heartbeatRuns.id, [...new Set(explicitRunIds)]))
      : eq(heartbeatRuns.issueId, input.issueId);

    const runs = await db
      .select()
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, input.companyId),
        inArray(heartbeatRuns.status, ["queued", "running"]),
        linkedRunCondition,
      ));

    const finalizedRunIds: string[] = [];
    const deferredIssueTerminalTerminations: Array<() => void> = [];
    const now = new Date();
    // [self-block 가드] 에이전트가 자기 이슈를 blocked 로 보고하는 것은 깨끗한 종료 보고인데,
    //   연결 run 전부를 절단하면 호출 중인 자기 run 에 SIGTERM 이 가고 cancelled/
    //   issue_status_blocked 로 기록되어 복구·재기상 루프를 만든다(2026-11 Oracle A1 실측:
    //   7일간 207회/17시간). blocked + excludeRunId 지정 시 그 run 만 건너뛰고 나머지
    //   queued/running run 은 그대로 절단한다.
    const selfExcludedRunId = input.status === "blocked" &&
      typeof input.excludeRunId === "string" &&
      input.excludeRunId.length > 0
      ? input.excludeRunId
      : null;
    for (const run of runs) {
      if (selfExcludedRunId !== null && run.id === selfExcludedRunId) continue;
      const trackedProcess = runningProcesses.get(run.id) ?? null;
      const terminalIssueClose = input.status === "done" || input.status === "cancelled";
      if (trackedProcess) {
        if (terminalIssueClose) {
          deferredIssueTerminalTerminations.push(() => {
            scheduleIssueTerminalChildTermination(trackedProcess.child, trackedProcess.graceSec);
          });
        } else {
          terminateChildProcessWithEscalation(trackedProcess.child, trackedProcess.graceSec);
          runningProcesses.delete(run.id);
        }
      } else {
        const terminateRecorded = () => {
          if (!terminateRecordedProcess(run.processPid, "SIGTERM")) return;
          const escalation = setTimeout(() => {
            terminateRecordedProcess(run.processPid, "SIGKILL");
          }, 5_000);
          escalation.unref();
        };
        if (terminalIssueClose) {
          deferredIssueTerminalTerminations.push(() => {
            const termination = setTimeout(terminateRecorded, issueTerminalChildGraceMs());
            termination.unref();
          });
        } else {
          terminateRecorded();
        }
      }

      const errorCode = input.status === "done"
        ? null
        : input.status === "cancelled"
          ? "cancelled"
          : "issue_status_blocked";
      const error = input.status === "done"
        ? null
        : input.status === "cancelled"
          ? "Issue cancelled while linked run was active; terminalized by control plane"
          : "Issue blocked while linked run was active; terminalized by control plane";

      const updated = await db.update(heartbeatRuns)
        .set({ status: issueTerminalStatus, error, errorCode, finishedAt: now, updatedAt: new Date() })
        .where(and(eq(heartbeatRuns.id, run.id), inArray(heartbeatRuns.status, ["queued", "running"])))
        .returning().then((rows) => rows[0] ?? null);
      if (!updated) continue;
      await recordHeartbeatTerminalOutcomeShadow(db, updated);

      publishHeartbeatRunStatus(publishLiveEvent, updated);
      await recordHeartbeatRunTerminalTransitionEvent(db, updated);
      await maybeRecordTerminalFinalization(db, updated, now);
      notifyHeartbeatRunTerminalObservability(updated);
      await setWakeupStatus(updated.wakeupRequestId, issueTerminalStatus === "succeeded" ? "completed" : issueTerminalStatus, {
        finishedAt: now,
        error,
      });
      await releaseRuntimeServicesForRun(updated.id).catch(() => undefined);
      activeRunExecutions.delete(updated.id);
      await finalizeAgentStatus(updated.agentId, issueTerminalStatus);
      await startNextQueuedRunForAgent(updated.agentId);
      finalizedRunIds.push(updated.id);
    }

    for (const scheduleTermination of deferredIssueTerminalTerminations) {
      scheduleTermination();
    }

    if (finalizedRunIds.length > 0) {
      logger.info(
        { issueId: input.issueId, status: input.status, runIds: finalizedRunIds },
        "terminalized active heartbeat runs after issue status transition",
      );
    }

    return { finalized: finalizedRunIds.length, runIds: finalizedRunIds };
  }
  // [mission-runtime busy 고착 회수기 wrapper] 코어 스윕은 mission-runtime-manager 참조.
  // 여기서는 (a) 회수된 이슈 웨이크업 재요청, (b) 위키 패턴 기록(비차단), (c) 로그만 담당한다.
  async function reapStaleBusyMissionRuntimes(opts?: {
    graceMs?: number;
    now?: Date;
  }): Promise<{ reaped: number; skippedActiveRun: number; skippedTerminalMission: number; casLost: number }> {
    const summary = await reapStaleBusyMissionRuntimesCore(db, {
      ...(opts?.graceMs !== undefined ? { graceMs: opts.graceMs } : {}),
      ...(opts?.now ? { now: opts.now } : {}),
      onReaped: async (reaped) => {
        try {
          await enqueueWakeup(reaped.agentId, {
            source: "automation",
            contextSnapshot: { issueId: reaped.issueId ?? undefined },
            reason: "retry_stale_busy_runtime",
          });
        } catch (err) {
          logger.warn({ err, agentId: reaped.agentId, issueId: reaped.issueId }, "busy reaper: wakeup re-request failed");
        }
        fireWikiRecord(wikiSvc, {
          companyId: reaped.companyId,
          agentId: reaped.agentId,
          missionId: reaped.missionId,
          pattern: "mission 런타임 busy 고착 (백킹 런 없음)",
          cause: "beginMissionAgentRuntimeRun이 busy로 표시한 뒤 completeMissionAgentRuntimeRun 완료 처리가 누락되어(서버 크래시 타이밍 등) 런타임이 새 이슈를 받지 못함.",
          solution: "recovery lane 회수기가 busy→idle 전환(CAS)하고 끊긴 이슈 웨이크업을 재요청했다. 재발 시 완료 처리 누락 경로(런 종료 처리 예외)를 추적할 것.",
          errorCode: "stale_busy_runtime_reaped",
        }, reaped.runtimeId);
      },
    });
    if (summary.reaped.length > 0) {
      logger.warn(
        { reaped: summary.reaped.map((entry) => ({ runtimeId: entry.runtimeId, agentId: entry.agentId, issueId: entry.issueId })),
          skippedActiveRun: summary.skippedActiveRun, casLost: summary.casLost },
        "mission runtime stale-busy reaper recovered runtimes",
      );
    }
    return {
      reaped: summary.reaped.length,
      skippedActiveRun: summary.skippedActiveRun,
      skippedTerminalMission: summary.skippedTerminalMission,
      casLost: summary.casLost,
    };
  }

  return { finalizeLinkedRunsForIssueStatus, reapStaleBusyMissionRuntimes };
}
