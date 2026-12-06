// server/src/services/missions/dead-target-superseded-run-guard.ts
//
// [목적] dead-target 에스컬레이션 억제 가드. 과거 실패/취소 런(dead run)이 이미 같은 미션의
//   신규 최상위 활성 런(running/pending)으로 대체된 경우, 새 에스컬레이션 이벤트/카드 및
//   `:after:` 재에스컬레이션 루프를 차단한다(자기 자신 억제는 금지).
import { and, desc, eq, gte, inArray, isNull, ne, notInArray } from "drizzle-orm";
import {
  issues,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";

const ACTIVE_WORKFLOW_RUN_STATUSES = ["running", "pending"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DeadRunRef = {
  readonly id: string;
  readonly createdAt: Date;
  readonly parentRunId: string | null;
  readonly rootRunId: string | null;
};

/**
 * Checks whether a mission has another top-level active (`running` or `pending`)
 * workflow run created at or after `workflowRunId`.
 */
export async function hasNewerActiveMissionWorkflowRun(db: Db, input: {
  readonly companyId: string;
  readonly missionId: string;
  readonly workflowRunId: string;
}): Promise<boolean> {
  const [target] = await db
    .select({ createdAt: workflowRuns.createdAt })
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.id, input.workflowRunId),
      eq(workflowRuns.companyId, input.companyId),
      eq(workflowRuns.missionId, input.missionId),
    ))
    .limit(1);
  if (!target) return false;
  const [newerActive] = await db
    .select({ id: workflowRuns.id })
    .from(workflowRuns)
    .where(and(
      ne(workflowRuns.id, input.workflowRunId),
      eq(workflowRuns.companyId, input.companyId),
      eq(workflowRuns.missionId, input.missionId),
      isNull(workflowRuns.parentRunId),
      inArray(workflowRuns.status, [...ACTIVE_WORKFLOW_RUN_STATUSES]),
      gte(workflowRuns.createdAt, target.createdAt),
    ))
    .limit(1);
  return Boolean(newerActive);
}

async function findMissionRunRef(
  db: Db,
  companyId: string,
  missionId: string,
  runId: string,
): Promise<DeadRunRef | null> {
  const [row] = await db
    .select({
      id: workflowRuns.id,
      createdAt: workflowRuns.createdAt,
      parentRunId: workflowRuns.parentRunId,
      rootRunId: workflowRuns.rootRunId,
    })
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.id, runId),
      eq(workflowRuns.companyId, companyId),
      eq(workflowRuns.missionId, missionId),
    ))
    .limit(1);
  return row ?? null;
}

async function resolveDeadTargetReference(db: Db, input: {
  readonly companyId: string;
  readonly missionId: string;
  readonly ownerActionIssueId: string;
  readonly sourceIssueId: string | null;
  readonly cardContextWorkflowRunId: string | null;
}): Promise<{ deadRun: DeadRunRef | null; fallbackCutoff: Date | null }> {
  if (input.cardContextWorkflowRunId) {
    const run = await findMissionRunRef(db, input.companyId, input.missionId, input.cardContextWorkflowRunId);
    if (run) return { deadRun: run, fallbackCutoff: null };
  }

  // cancelled 등 모든 상태의 런을 대상으로 원천 이슈 -> step run -> workflow run 연결을 조회한다.
  if (input.sourceIssueId) {
    const [byStepRun] = await db
      .select({
        id: workflowRuns.id,
        createdAt: workflowRuns.createdAt,
        parentRunId: workflowRuns.parentRunId,
        rootRunId: workflowRuns.rootRunId,
      })
      .from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
      .where(and(
        eq(workflowStepRuns.issueId, input.sourceIssueId),
        eq(workflowRuns.companyId, input.companyId),
        eq(workflowRuns.missionId, input.missionId),
      ))
      .orderBy(desc(workflowRuns.createdAt))
      .limit(1);
    if (byStepRun) return { deadRun: byStepRun, fallbackCutoff: null };
  }

  const [toolTarget] = await db
    .select({ workflowRunId: workflowTransitionEvents.workflowRunId })
    .from(workflowTransitionEvents)
    .where(and(
      eq(workflowTransitionEvents.companyId, input.companyId),
      eq(workflowTransitionEvents.missionId, input.missionId),
      eq(workflowTransitionEvents.issueId, input.ownerActionIssueId),
      eq(workflowTransitionEvents.eventType, "owner_tool_recovery_target_v1"),
    ))
    .orderBy(desc(workflowTransitionEvents.createdAt))
    .limit(1);
  if (toolTarget?.workflowRunId) {
    const run = await findMissionRunRef(db, input.companyId, input.missionId, toolTarget.workflowRunId);
    if (run) return { deadRun: run, fallbackCutoff: null };
  }

  let sourceCreatedAt: Date | null = null;
  if (input.sourceIssueId) {
    const [sourceIssue] = await db
      .select({ originRunId: issues.originRunId, createdAt: issues.createdAt })
      .from(issues)
      .where(and(eq(issues.id, input.sourceIssueId), eq(issues.companyId, input.companyId)))
      .limit(1);
    sourceCreatedAt = sourceIssue?.createdAt ?? null;
    if (sourceIssue?.originRunId && UUID_RE.test(sourceIssue.originRunId)) {
      const run = await findMissionRunRef(db, input.companyId, input.missionId, sourceIssue.originRunId);
      if (run) return { deadRun: run, fallbackCutoff: null };
    }
  }

  if (sourceCreatedAt) return { deadRun: null, fallbackCutoff: sourceCreatedAt };

  const [ownerAction] = await db
    .select({ createdAt: issues.createdAt })
    .from(issues)
    .where(and(eq(issues.id, input.ownerActionIssueId), eq(issues.companyId, input.companyId)))
    .limit(1);
  return { deadRun: null, fallbackCutoff: ownerAction?.createdAt ?? null };
}

/**
 * Returns true when a dead-target escalation is superseded by another top-level active
 * (`running` or `pending`) workflow run on the same mission, while never self-suppressing
 * a dead target that belongs to the active run itself.
 */
export async function isDeadTargetSupersededByActiveRun(db: Db, input: {
  readonly companyId: string;
  readonly missionId: string | null | undefined;
  readonly ownerActionIssueId: string;
  readonly sourceIssueId: string | null;
  readonly cardContextWorkflowRunId: string | null;
}): Promise<boolean> {
  if (!input.missionId) return false;
  const { deadRun, fallbackCutoff } = await resolveDeadTargetReference(db, {
    companyId: input.companyId,
    missionId: input.missionId,
    ownerActionIssueId: input.ownerActionIssueId,
    sourceIssueId: input.sourceIssueId,
    cardContextWorkflowRunId: input.cardContextWorkflowRunId,
  });

  if (deadRun) {
    const excludedRunIds = Array.from(new Set([
      deadRun.id,
      ...(deadRun.parentRunId ? [deadRun.parentRunId] : []),
      ...(deadRun.rootRunId ? [deadRun.rootRunId] : []),
    ]));
    const [newerActive] = await db
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(and(
        notInArray(workflowRuns.id, excludedRunIds),
        eq(workflowRuns.companyId, input.companyId),
        eq(workflowRuns.missionId, input.missionId),
        isNull(workflowRuns.parentRunId),
        inArray(workflowRuns.status, [...ACTIVE_WORKFLOW_RUN_STATUSES]),
        gte(workflowRuns.createdAt, deadRun.createdAt),
      ))
      .limit(1);
    return Boolean(newerActive);
  }

  if (!fallbackCutoff) return false;
  const [newerActive] = await db
    .select({ id: workflowRuns.id })
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.companyId, input.companyId),
      eq(workflowRuns.missionId, input.missionId),
      isNull(workflowRuns.parentRunId),
      inArray(workflowRuns.status, [...ACTIVE_WORKFLOW_RUN_STATUSES]),
      gte(workflowRuns.createdAt, fallbackCutoff),
    ))
    .limit(1);
  return Boolean(newerActive);
}
