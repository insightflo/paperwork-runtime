// server/src/services/workflow/control-flow/qa-remediation-settled-history.ts
//
// [purpose] Fail-closed proof that every scoped mechanical remediation preparation is settled by
// exactly one valid completion and that the current official QA rejection is a newer non-mechanical
// request_changes verdict. This is a read-only history classifier; it grants no execution authority.

import { and, desc, eq, inArray } from "drizzle-orm";
import { workflowTransitionEvents, type Db } from "@paperwork/db";
import { heartbeatRunScopedToIssue, loadLatestQaRemediations } from "../validation-verdict-ledger.js";
import { QA_REMEDIATION_EVENT_TYPE } from "./qa-remediation-contract.js";
import {
  QA_REMEDIATION_PREPARATION_EVENT_TYPE,
  parseQaRemediationPreparation,
  type QaRemediationPreparation,
} from "./qa-remediation-preparation-contract.js";
import {
  QA_REMEDIATION_COMPLETION_EVENT_TYPE,
  parseQaRemediationCompletion,
  type QaRemediationCompletion,
} from "./qa-remediation-completion.js";
import { readQaRemediationSupersededMarkerRow } from "./qa-remediation-superseded.js";

type Row = typeof workflowTransitionEvents.$inferSelect;
type QaRunScope = Pick<typeof import("@paperwork/db").workflowStepRuns.$inferSelect, "id" | "issueId">;

function lacksMechanicalRemediations(payload: Record<string, unknown>): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  return !Object.hasOwn(payload, "remediations") || payload.remediations === undefined;
}

function inScope(p: QaRemediationPreparation | QaRemediationCompletion, input: {
  companyId: string; workflowRunId: string; producerStepRunId: string;
}): boolean {
  return p.companyId === input.companyId && p.workflowRunId === input.workflowRunId
    && p.producer.stepRunId === input.producerStepRunId;
}

/** True only for fully settled mechanical history superseded by a newer non-mechanical rejection. */
export async function isSettledRemediationSupersededByNonMechanicalRejection(
  db: Pick<Db, "select">,
  input: {
    readonly companyId: string;
    readonly workflowRunId: string;
    readonly producerStepRunId: string;
    readonly qaRuns: readonly QaRunScope[];
  },
): Promise<boolean> {
  const qaStepRunIds = input.qaRuns.map((qa) => qa.id);
  if (qaStepRunIds.length === 0 || input.qaRuns.some((qa) => !qa.issueId)) return false;
  const scope = and(
    eq(workflowTransitionEvents.companyId, input.companyId),
    eq(workflowTransitionEvents.workflowRunId, input.workflowRunId),
    eq(workflowTransitionEvents.workflowStepRunId, input.producerStepRunId),
  );
  const [preparationRows, completionRows, legacyRows] = await Promise.all([
    db.select().from(workflowTransitionEvents).where(and(scope,
      eq(workflowTransitionEvents.eventType, QA_REMEDIATION_PREPARATION_EVENT_TYPE))),
    db.select().from(workflowTransitionEvents).where(and(scope,
      eq(workflowTransitionEvents.eventType, QA_REMEDIATION_COMPLETION_EVENT_TYPE))),
    db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, input.companyId),
      eq(workflowTransitionEvents.workflowRunId, input.workflowRunId),
      inArray(workflowTransitionEvents.workflowStepRunId, qaStepRunIds),
      eq(workflowTransitionEvents.eventType, QA_REMEDIATION_EVENT_TYPE))),
  ]);
  // [Gate 1 r2] 이 검사는 unfiltered 목록에 그대로 둔다 — 예약 흔적 존재 자체가 이 판정의 전제다.
  if (preparationRows.length === 0 || legacyRows.length > 0) return false;

  const preparations: Array<{ row: Row; preparation: QaRemediationPreparation }> = [];
  for (const row of preparationRows) {
    let preparation: QaRemediationPreparation;
    try { preparation = parseQaRemediationPreparation(row.payload); } catch { return false; }
    if (row.id !== preparation.preparationId || !inScope(preparation, input)) return false;
    preparations.push({ row, preparation });
  }
  const completions: Array<{ row: Row; completion: QaRemediationCompletion }> = [];
  for (const row of completionRows) {
    let completion: QaRemediationCompletion;
    try { completion = parseQaRemediationCompletion(row.payload); } catch { return false; }
    if (row.id !== completion.completionId || !inScope(completion, input)) return false;
    completions.push({ row, completion });
  }
  // [STUCK-RESERVATION-AND-RUNTIME Stage 1b] superseded 표지가 있는 예약은 완료 비교에서 제외한다 —
  //   죽은 예약은 완료를 남기지 않으므로(표지 조건 4) 완료 수 요구가 이 표지를 영구 held 로
  //   만든다. 표지 작성 시각은 이후 비-기계적 반려가 「표지 이후 새 사이클」임을 증명하는 기준
  //   시각이 된다(완료가 0개면 표지 시각이 그대로 기준).
  const markerTimes: number[] = [];
  const activePreparations: Array<{ row: Row; preparation: QaRemediationPreparation }> = [];
  for (const entry of preparations) {
    const marker = await readQaRemediationSupersededMarkerRow(db, entry.preparation);
    if (marker) {
      const time = marker.createdAt.getTime();
      if (!Number.isFinite(time)) return false;
      markerTimes.push(time);
      continue;
    }
    activePreparations.push(entry);
  }
  const activePreparationIds = new Set(activePreparations.map(({ preparation }) => preparation.preparationId));
  const activeCompletions = completions.filter(({ completion }) => activePreparationIds.has(completion.preparationId));
  if (activeCompletions.length !== activePreparations.length) return false;
  for (const { preparation } of activePreparations) {
    if (activeCompletions.filter(({ completion }) => completion.preparationId === preparation.preparationId).length !== 1) return false;
  }
  const completionTimes = activeCompletions.map(({ row }) => row.createdAt.getTime());
  if (completionTimes.some((time) => !Number.isFinite(time))) return false;
  // 기준 시각: 마지막 완료 시각과 (있으면) 표지 시각의 최댓값 — 새 비-기계적 반려는 이보다 나중이어야 한다.
  const referenceTimes = [...completionTimes, ...markerTimes];
  if (referenceTimes.length === 0) return false;
  const referenceAt = Math.max(...referenceTimes);
  const completedVerdictIds = new Set(activeCompletions.flatMap(({ completion }) =>
    completion.verdicts.map((verdict) => verdict.eventId)));

  let nonMechanicalCount = 0;
  for (const qaRun of input.qaRuns) {
    const issueId = qaRun.issueId!;
    const mechanical = await loadLatestQaRemediations({ db, companyId: input.companyId, issueId });
    if (mechanical) continue;
    const [latest] = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, input.companyId),
      eq(workflowTransitionEvents.issueId, issueId),
      eq(workflowTransitionEvents.eventType, "workflow_validation_verdict"),
      eq(workflowTransitionEvents.reason, "workflow_api"),
    )).orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id)).limit(1);
    if (!latest || latest.workflowStepRunId !== qaRun.id || latest.verdict !== "request_changes"
      || completedVerdictIds.has(latest.id) || !lacksMechanicalRemediations(latest.payload)) return false;
    if (!(latest.createdAt.getTime() > referenceAt)) return false;
    if (!await heartbeatRunScopedToIssue(db, latest.heartbeatRunId, { companyId: input.companyId, issueId })) return false;
    nonMechanicalCount += 1;
  }
  return nonMechanicalCount > 0;
}
