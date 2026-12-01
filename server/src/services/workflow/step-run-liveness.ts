// [목적] step 실행 생존 판정의 단일 SQL 조각(P0-25). 이전에는 reconciler·deadlock-reconciler·
//   rework-liveness 가 각각 복제된 조각을 들고 있었고, 그 안의 이슈상태 절이 step run 자체 상태를
//   보지 않아 failed/skipped step 의 열린 이슈(todo/in_progress/in_review)가 영원히 "실행 중"으로
//   세어져 stuck/deadlock 수렴을 영구 차단했다(2026-11 장기 running 3건).
//   계약: heartbeat 채널(lifecycle-active/in-flight)은 실행 증거이므로 step status 와 무관하게 보호하고,
//   bare 이슈상태 절(표시 상태일 뿐 실행 증거가 아님)만 step run 자체가 비종결(pending/running/queued)일
//   때로 제한한다. terminal step 의 열린 이슈는 더 이상 생존 근거가 아니다.
// [수정시 주의] 세 소비자가 이 조각 하나를 공유한다 — 한쪽만 바꾸면 수렴 발산(영구 running)이 재발한다.
import { inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns, issues, workflowStepRuns } from "@paperclipai/db";
import {
  lifecycleActiveClause,
  lifecycleInFlightClause,
} from "../heartbeat-finalization/lifecycle-active.js";

/** step run 실행 생존 공용 술어. lifecycle 술어는 pass 당 1회만 읽히도록 내부에서 조회한다. */
export async function liveStepRunClause(
  db: Db,
  input?: { readonly issueStatuses?: readonly string[] },
): Promise<SQL> {
  const issueStatuses = input?.issueStatuses ?? ["todo", "in_progress", "in_review"];
  const stepExecutionLiveness = await lifecycleActiveClause(db);
  const heartbeatChannelLiveness = await lifecycleInFlightClause(db);
  return sql`(
    EXISTS (
      SELECT 1 FROM ${heartbeatRuns}
      WHERE (
        ${heartbeatRuns.issueId} = ${workflowStepRuns.issueId}
        OR ${heartbeatRuns.workflowStepRunId} = ${workflowStepRuns.id}
      )
      AND (${stepExecutionLiveness})
    )
    OR (
      ${workflowStepRuns.status} IN ('pending', 'running', 'queued')
      AND EXISTS (
        SELECT 1 FROM ${issues}
        WHERE ${issues.id} = ${workflowStepRuns.issueId}
          AND ${inArray(issues.status, [...issueStatuses])}
      )
    )
    OR EXISTS (
      SELECT 1 FROM ${heartbeatRuns}
      WHERE ${heartbeatRuns.issueId} = ${workflowStepRuns.issueId}
        AND (${heartbeatChannelLiveness})
    )
  )`;
}
