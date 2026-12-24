// server/src/services/heartbeat-followup-step-promotion.ts
//
// [purpose] S1-10: 대기(queued/deferred) 웨이크가 run 으로 승격되고 startLinkedIssue 가
//   이슈를 실제 시작했을 때(CAS 성공), 같은 트랜잭션에서 연결된 workflow step 을
//   pending → running 으로 옮긴다. 종전에는 이슈만 in_progress 가 되고 스텝은 pending 에
//   남아, 승격된 에이전트의 artifact tool 호출이 422 artifact_tool_step_binding_required
//   로 실패했다(RES-14955/14958/14961 — pending 스텝은 bindAttempt 의 running 검사에 걸림).
// [재사용] 상태 작성은 기존 단일 작성자 setWorkflowStepRunStatus 만 쓴다(두 번째 writer 금지).
//   기존 pending→running 동기화(workflow-issue-state-sync)가 쓰는 필드만 쓴다:
//   status/startedAt(승격 시각)/completedAt=null. dispatch owner 필드는 claim 소유다.
// [CAS 울타리] step id + status=pending + issueId=승격된 이슈 + executionGeneration=웨이크 세대
//   + 같은 회사의 run 이 여전히 running(EXISTS, 잠금 없음) + workflowRetry.state='waiting' 제외.
//   0행은 no-op + debug 로그이고 승격을 절대 실패·롤백하지 않는다.
// [잠금 순서] 호출부(startLinkedIssue)가 이슈 행을 먼저 갱신한 뒤 이 CAS 가 단일 스텝 행만
//   갱신한다 — issue → step 순서는 기존 wake 등록(heartbeat-workflow-wake)·qa-correction-delivery-root
//   와 같다. mission→run→step 순서로 잠그는 lockProducerSelection 을 여기서 쓰지 않는다(Gate-1).
//   EXISTS 서브쿼리는 workflow_runs 에 행 잠금을 만들지 않으므로 순서 역전이 생기지 않는다.

import { and, eq, exists, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { workflowRuns, workflowStepRuns } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { setWorkflowStepRunStatus } from "./workflow/step-status-fencing.js";

/** Promoted wake → step running. Single-writer CAS; a miss is a logged no-op, never a promotion failure. */
export async function markPromotedWorkflowStepRunning(db: Db, input: {
  companyId: string; issueId: string; runId: string;
  stepRunId: string; workflowExecutionGeneration: number; now: Date;
}): Promise<void> {
  const sameCompanyRunStillRunning = exists(db.select({ id: workflowRuns.id }).from(workflowRuns).where(and(
    eq(workflowRuns.id, workflowStepRuns.workflowRunId),
    eq(workflowRuns.companyId, input.companyId),
    eq(workflowRuns.status, "running"),
  )));
  const updated = await setWorkflowStepRunStatus(db, {
    stepRunId: input.stepRunId,
    status: "running",
    patch: { startedAt: input.now, completedAt: null },
    expectedStatuses: ["pending"],
    extraConditions: [
      eq(workflowStepRuns.issueId, input.issueId),
      eq(workflowStepRuns.executionGeneration, input.workflowExecutionGeneration),
      sameCompanyRunStillRunning,
      sql`coalesce((${workflowStepRuns.metadata} -> 'workflowRetry' ->> 'state'), '') <> 'waiting'`,
    ],
  });
  logger.debug(
    {
      stepRunId: input.stepRunId, issueId: input.issueId, runId: input.runId,
      workflowExecutionGeneration: input.workflowExecutionGeneration, moved: Boolean(updated),
    },
    "promoted_wakeup_step_status_cas",
  );
}
