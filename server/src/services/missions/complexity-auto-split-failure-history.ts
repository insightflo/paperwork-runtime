// server/src/services/missions/complexity-auto-split-failure-history.ts
//
// [파일 목적] 수정/회복 계획 유닛의 구조적 원본 좌표(sourceStepId)를 원본 workflow run 의
//   durable heartbeat/activity 기록과 연결해 complexity auto-split 이 요구하는
//   turn_budget_exhausted/no_progress_loop 이력으로 변환한다. 자연어 오류 문구·stdout·stderr·
//   코멘트는 절대 읽지 않고, 기록 부재는 빈 이력으로 fail-open 한다.
import { and, eq, inArray, or } from "drizzle-orm";
import { activityLog, heartbeatRuns, workflowStepRuns, type Db } from "@paperclipai/db";

type PlanUnit = Record<string, unknown>;

type FailureCounts = {
  turnBudgetExhaustedCount: number;
  noProgressLoopCount: number;
};

const TURN_BUDGET_ERROR_CODES = new Set(["turn_budget_exhausted", "commandcode_max_turns"]);
const NO_PROGRESS_ERROR_CODES = new Set(["no_progress_loop"]);
const FAILURE_STATUSES = new Set(["failed", "timed_out"]);

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function emptyCounts(): FailureCounts {
  return { turnBudgetExhaustedCount: 0, noProgressLoopCount: 0 };
}

function hasCounts(counts: FailureCounts): boolean {
  return counts.turnBudgetExhaustedCount > 0 || counts.noProgressLoopCount > 0;
}

function entryKind(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const kind = record.kind ?? record.type ?? record.code;
  return typeof kind === "string" ? kind : null;
}

/**
 * 원본 실행 스텝 ID별 구조화 실패 횟수를 읽는다.
 * - turn budget: heartbeat_runs.errorCode 의 exact machine code 만 인정한다.
 *   commandcode_max_turns 는 현재 adapter 가 기록하는 동일 사건의 저장 코드다.
 * - no-progress loop: exact no_progress_loop 코드 또는 issue.no_progress_auto_blocked
 *   activity 의 details.reason === consecutive_no_progress 구조화 메타데이터만 인정한다.
 */
export async function collectComplexityAutoSplitFailureHistory(
  db: Pick<Db, "select">,
  input: { companyId: string; sourceWorkflowRunId: string | null | undefined; sourceStepIds: readonly string[] },
): Promise<Map<string, FailureCounts>> {
  const result = new Map<string, FailureCounts>();
  const requestedStepIds = [...new Set(input.sourceStepIds.map(nonEmptyString).filter((id): id is string => id !== null))];
  if (!input.sourceWorkflowRunId || requestedStepIds.length === 0) return result;

  const stepRows = await db
    .select({ id: workflowStepRuns.id, stepId: workflowStepRuns.stepId, issueId: workflowStepRuns.issueId })
    .from(workflowStepRuns)
    .where(and(
      eq(workflowStepRuns.workflowRunId, input.sourceWorkflowRunId),
      inArray(workflowStepRuns.stepId, requestedStepIds),
    ));
  if (stepRows.length === 0) return result;

  const stepRunIds = stepRows.map((row) => row.id);
  const issueIds = [...new Set(stepRows.map((row) => row.issueId).filter((id): id is string => typeof id === "string" && id.length > 0))];
  const stepIdByStepRunId = new Map(stepRows.map((row) => [row.id, row.stepId]));
  const stepIdByIssueId = new Map<string, string>();
  for (const row of stepRows) {
    if (row.issueId && !stepIdByIssueId.has(row.issueId)) stepIdByIssueId.set(row.issueId, row.stepId);
  }
  for (const stepId of stepRows.map((row) => row.stepId)) result.set(stepId, emptyCounts());

  const scopeConditions = [
    ...(stepRunIds.length > 0 ? [inArray(heartbeatRuns.workflowStepRunId, stepRunIds)] : []),
    ...(issueIds.length > 0 ? [inArray(heartbeatRuns.issueId, issueIds)] : []),
  ];
  const heartbeatRows = scopeConditions.length > 0
    ? await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        workflowStepRunId: heartbeatRuns.workflowStepRunId,
        issueId: heartbeatRuns.issueId,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, input.companyId), or(...scopeConditions)))
    : [];

  const noProgressHeartbeatIds = new Set<string>();
  for (const row of heartbeatRows) {
    if (!FAILURE_STATUSES.has(row.status)) continue;
    const stepId = (row.workflowStepRunId ? stepIdByStepRunId.get(row.workflowStepRunId) : undefined)
      ?? (row.issueId ? stepIdByIssueId.get(row.issueId) : undefined);
    if (!stepId) continue;
    const counts = result.get(stepId);
    if (!counts) continue;
    if (row.errorCode && TURN_BUDGET_ERROR_CODES.has(row.errorCode)) {
      counts.turnBudgetExhaustedCount += 1;
    }
    if (row.errorCode && NO_PROGRESS_ERROR_CODES.has(row.errorCode)) {
      counts.noProgressLoopCount += 1;
      noProgressHeartbeatIds.add(row.id);
    }
  }

  if (issueIds.length > 0) {
    const activityRows = await db
      .select({ entityId: activityLog.entityId, runId: activityLog.runId, details: activityLog.details })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.action, "issue.no_progress_auto_blocked"),
        eq(activityLog.entityType, "issue"),
        inArray(activityLog.entityId, issueIds),
      ));
    for (const row of activityRows) {
      if (row.details?.reason !== "consecutive_no_progress") continue;
      if (row.runId && noProgressHeartbeatIds.has(row.runId)) continue;
      const stepId = stepIdByIssueId.get(row.entityId);
      const counts = stepId ? result.get(stepId) : undefined;
      if (counts) counts.noProgressLoopCount += 1;
    }
  }

  for (const [stepId, counts] of result) {
    if (!hasCounts(counts)) result.delete(stepId);
  }
  return result;
}

/**
 * 계획 유닛에 서버가 읽은 이력을 idempotent 하게 첨부한다. 이력이 없는 유닛은 같은 객체를
 * 유지한다. 기존 자유 이력은 보존하되 두 canonical kind 는 서버 측정값으로 대체해 재시도
 * 재첨부에서도 중복되지 않게 한다.
 */
export async function attachComplexityAutoSplitFailureHistory(
  db: Pick<Db, "select">,
  input: { companyId: string; sourceWorkflowRunId: string | null | undefined; units: readonly PlanUnit[] },
): Promise<PlanUnit[]> {
  const sourceStepIds = input.units.map((unit) => nonEmptyString(unit.sourceStepId)).filter((id): id is string => id !== null);
  const historyByStepId = await collectComplexityAutoSplitFailureHistory(db, {
    companyId: input.companyId,
    sourceWorkflowRunId: input.sourceWorkflowRunId,
    sourceStepIds,
  });
  if (historyByStepId.size === 0) return [...input.units];

  return input.units.map((unit) => {
    const sourceStepId = nonEmptyString(unit.sourceStepId);
    const counts = sourceStepId ? historyByStepId.get(sourceStepId) : undefined;
    if (!counts || !hasCounts(counts)) return unit;
    const existingHistory = Array.isArray(unit.failureHistory) ? unit.failureHistory : [];
    const preservedHistory = existingHistory.filter((entry) => {
      const kind = entryKind(entry);
      return kind !== "turn_budget_exhausted" && kind !== "no_progress_loop";
    });
    const measuredHistory = [
      ...(counts.turnBudgetExhaustedCount > 0
        ? [{ kind: "turn_budget_exhausted", count: counts.turnBudgetExhaustedCount, source: "structured_heartbeat_history" }]
        : []),
      ...(counts.noProgressLoopCount > 0
        ? [{ kind: "no_progress_loop", count: counts.noProgressLoopCount, source: "structured_heartbeat_history" }]
        : []),
    ];
    return {
      ...unit,
      turnBudgetExhaustedCount: counts.turnBudgetExhaustedCount,
      noProgressLoopCount: counts.noProgressLoopCount,
      failureHistory: [...preservedHistory, ...measuredHistory],
    };
  });
}
