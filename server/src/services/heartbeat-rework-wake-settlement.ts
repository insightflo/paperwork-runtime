// server/src/services/heartbeat-rework-wake-settlement.ts
//
// [파일 목적] S1-38 rework-wake 계획의 rule 1·2 공용 헬퍼: 새 resume wake(세대 G)가
//   도착할 때 같은 step 의 "plain deferred row"를 찾아 정산(settle)한다.
//   heartbeat-enqueue-wakeup.ts 안의 기존 트랜잭션(이슈 행 락 보유)에서만 호출된다.
// [plain deferred row] status=deferred_issue_execution, runId IS NULL, idempotencyKey IS NULL,
//   같은 typed workflowStepRunId, typed 정수 세대(review 2 note 4: mergeableWakeupKeyCondition
//   만으로는 workflow-step-retry: 키가 통과되므로 idempotencyKey IS NULL 을 명시한다).
//   판정은 typed 컬럼만 쓴다(텍스트 파싱 금지).
// [정산 상태] review 2 note 1: direct 가지는 coalesced + runId=새 run(트랜잭션 안에서 run 생성
//   후에 채운다), mission-queue 가지와 rule 1 의 supersede 는 completed + runId null
//   (heartbeat-queued-issue-admission 의 superseded 관례 — coalesced+runId null 은
//   terminal-alert-wakeup-liveness 가 영구 live 로 읽는다).
// [잠금 순서] 호출부는 이슈 행 FOR UPDATE 를 이미 잡고 있다. 이 헬퍼의 wake 행 FOR UPDATE 는
//   이슈 락 이후, insertWorkflowWakeRequest 의 step 잠금 이전에만 실행된다(review 2 note 2:
//   이슈 락 이전에 wake 행을 잠그지 않는다). 승격 스윕(promoteStoredDeferredWakes)도
//   issue → wake 순서로 잠그므로 교착이 없다.
// [문맥 병합] review 2 note 3: 정산 행이 "스스로 resume wake"이고 세대가 G 와 같을 때만 저장
//   문맥을 새 wake 문맥 아래에 병합한다(mergeCoalescedContextSnapshot). 병합 후 새 wake의
//   identity·wake-origin 키를 다시 적용해 새 run 이 새 wake 의 사유·증거를 갖게 한다(시도
//   증명은 insertWorkflowWakeRequest 가 새 wake 행에 심는 것이므로 항상 새 wake 것이다).
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { agentWakeupRequests, type Db } from "@paperwork/db";
import { parseObject } from "../adapters/utils.js";
import { deriveTaskKey } from "./heartbeat-run-context.js";
import { mergeCoalescedContextSnapshot } from "./heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "./heartbeat-workflow-resume-wake.js";
import { refreshStepInputManifest } from "./wake-context-hygiene.js";

type WakeRow = typeof agentWakeupRequests.$inferSelect;
/** Both the root Db and an open transaction satisfy this; the caller owns the issue lock. */
type Tx = Pick<Db, "select" | "update">;

/** mergeCoalescedContextSnapshot 이 기존 행 값으로 유지하는 identity·wake-origin 키.
 *  새 wake가 이 run 의 실행 권위이므로 병합 뒤 다시 새 wake 값으로 덮는다(note 3). */
const NEW_WAKE_AUTHORITY_KEYS = [
  "workflowRunId", "workflowStepRunId", "workflowExecutionGeneration", "issueId", "missionId",
  "source", "wakeReason", "wakeSource", "wakeTriggerDetail",
] as const;

/** Same-step plain deferred rows, locked FOR UPDATE (issue lock already held by the caller). */
export async function findPlainDeferredResumeRows(tx: Tx, input: {
  companyId: string; agentId: string; workflowStepRunId: string;
}): Promise<WakeRow[]> {
  return tx
    .select()
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.agentId, input.agentId),
      eq(agentWakeupRequests.workflowStepRunId, input.workflowStepRunId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      isNull(agentWakeupRequests.runId),
      isNull(agentWakeupRequests.idempotencyKey),
      isNotNull(agentWakeupRequests.workflowExecutionGeneration),
    ))
    .orderBy(asc(agentWakeupRequests.requestedAt))
    .for("update");
}

/** Terminal settle of already-locked rows. The direct branch fills runId afterwards. */
export async function settleDeferredResumeRows(tx: Tx, rows: WakeRow[], input: {
  status: "coalesced" | "completed"; finishedAt: Date;
}): Promise<void> {
  if (rows.length === 0) return;
  await tx
    .update(agentWakeupRequests)
    .set({
      status: input.status,
      finishedAt: input.finishedAt,
      updatedAt: input.finishedAt,
      ...(input.status === "completed" ? { error: null } : {}),
    })
    .where(inArray(agentWakeupRequests.id, rows.map((row) => row.id)));
}

/** True when the deferred row itself is a workflow-step resume wake. */
function isEqualGenerationResumeRow(row: WakeRow, contextKey: string): boolean {
  const storedContext = parseObject(parseObject(row.payload)[contextKey]);
  return isWorkflowStepResumeWake({
    requestKind: row.requestKind,
    reason: row.reason,
    payload: row.payload,
    contextSnapshot: storedContext,
  });
}

/** Stored context of an equal-generation resume row, merged below the new wake's context.
 *  Returns null for any other row (settle-only, never merge foreign wake origins). */
export function mergeSettledResumeWakeContext(
  row: WakeRow,
  newWakeContext: Record<string, unknown>,
  contextKey: string,
  wakeGeneration: number,
): Record<string, unknown> | null {
  if (row.workflowExecutionGeneration === null || row.workflowExecutionGeneration !== wakeGeneration) return null;
  if (!isEqualGenerationResumeRow(row, contextKey)) return null;
  const storedContext = parseObject(parseObject(row.payload)[contextKey]);
  const merged = mergeCoalescedContextSnapshot(storedContext, newWakeContext);
  for (const key of NEW_WAKE_AUTHORITY_KEYS) {
    if (Object.hasOwn(newWakeContext, key)) merged[key] = newWakeContext[key];
  }
  refreshStepInputManifest(merged, deriveTaskKey(merged, null));
  return merged;
}
