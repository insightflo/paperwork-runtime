import { and, desc, eq, gte, inArray, notInArray, or, sql } from "drizzle-orm";
import {
  heartbeatRuns,
  issues,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { liveStepRunClause } from "../workflow/step-run-liveness.js";
import { hasPendingHumanWaitEngineCard } from "../workflow/human-wait-engine-card.js";
import {
  ensureDeadTargetHumanEscalation,
  OWNER_DEAD_TARGET_ESCALATION_EVENT,
  OWNER_DECISION_NOT_APPLIED_EVENT,
} from "./mission-owner-dead-target-loop.js";

function maxDate(
  current: Date | null,
  candidates: ReadonlyArray<Date | null | undefined>,
): Date | null {
  let best = current;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!best || candidate.getTime() > best.getTime()) best = candidate;
  }
  return best;
}

/**
 * Resolves the latest activity timestamp for a native workflow run across its
 * fallback timestamp, step-run timestamps, non-escalation transition events,
 * and linked heartbeat runs.
 */
export async function resolveNativeWorkflowRunLastActivityAt(db: Db, input: {
  readonly companyId: string;
  readonly runId: string;
  readonly fallbackObservedAt?: Date | null;
}): Promise<Date | null> {
  let latest = maxDate(null, [input.fallbackObservedAt]);

  const [stepRows, [latestTransition]] = await Promise.all([
    db
      .select({
        id: workflowStepRuns.id,
        issueId: workflowStepRuns.issueId,
        startedAt: workflowStepRuns.startedAt,
        completedAt: workflowStepRuns.completedAt,
        lastDispatchAttemptAt: workflowStepRuns.lastDispatchAttemptAt,
        lastDispatchAcceptedAt: workflowStepRuns.lastDispatchAcceptedAt,
        evidenceReadyAt: workflowStepRuns.evidenceReadyAt,
        dispatchReadyAt: workflowStepRuns.dispatchReadyAt,
      })
      .from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
      .where(and(
        eq(workflowStepRuns.workflowRunId, input.runId),
        eq(workflowRuns.companyId, input.companyId),
      )),
    db
      .select({ createdAt: workflowTransitionEvents.createdAt })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, input.companyId),
        eq(workflowTransitionEvents.workflowRunId, input.runId),
        notInArray(workflowTransitionEvents.eventType, [
          OWNER_DEAD_TARGET_ESCALATION_EVENT,
          OWNER_DECISION_NOT_APPLIED_EVENT,
        ]),
      ))
      .orderBy(desc(workflowTransitionEvents.createdAt))
      .limit(1),
  ]);

  latest = maxDate(latest, [latestTransition?.createdAt]);

  const stepRunIds: string[] = [];
  const stepIssueIds = new Set<string>();
  for (const row of stepRows) {
    stepRunIds.push(row.id);
    if (row.issueId) stepIssueIds.add(row.issueId);
    latest = maxDate(latest, [
      row.startedAt,
      row.completedAt,
      row.lastDispatchAttemptAt,
      row.lastDispatchAcceptedAt,
      row.evidenceReadyAt,
      row.dispatchReadyAt,
    ]);
  }

  const hbLinkFilters = [
    ...(stepRunIds.length > 0 ? [inArray(heartbeatRuns.workflowStepRunId, stepRunIds)] : []),
    ...(stepIssueIds.size > 0 ? [inArray(heartbeatRuns.issueId, Array.from(stepIssueIds))] : []),
  ];
  if (hbLinkFilters.length > 0) {
    const hbRows = await db
      .select({
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        updatedAt: heartbeatRuns.updatedAt,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, input.companyId),
        hbLinkFilters.length === 1 ? hbLinkFilters[0] : or(...hbLinkFilters),
      ));
    for (const hb of hbRows) {
      latest = maxDate(latest, [hb.startedAt, hb.finishedAt, hb.updatedAt]);
    }
  }

  return latest;
}

/** Same 15-minute freshness window as OWNER_EXECUTION_STALE_AFTER_MS in dead-target-owner-liveness. */
const ASSIGNEE_BUSY_FRESH_WINDOW_MS = 15 * 60 * 1000;
const NON_TERMINAL_STEP_RUN_STATUSES = ["pending", "running", "queued"];

/**
 * [STALE-BACKSTOP-BUSY-GUARD-1] Structured capacity-wait probe for the stale backstop. A queued
 * heartbeat does not refresh activity timestamps, so a step waiting for a maxConcurrentRuns slot
 * looks stale. Returns true when (1) any heartbeat linked to a non-terminal step run (by
 * workflowStepRunId, issueId column, or contextSnapshot issueId) is still queued/running, or
 * (2) an agent bound to those steps (issue assignee or step-linked heartbeat agent) has a fresh
 * running heartbeat elsewhere. An idle agent or a running row without updates for 15 minutes is
 * not busy, so true stalls still escalate.
 */
async function isStaleRunWaitingOnBusyExecution(db: Db, input: {
  readonly companyId: string;
  readonly runId: string;
  readonly now: Date;
}): Promise<boolean> {
  const openSteps = await db
    .select({ id: workflowStepRuns.id, issueId: workflowStepRuns.issueId, assigneeAgentId: issues.assigneeAgentId })
    .from(workflowStepRuns)
    .leftJoin(issues, and(eq(issues.id, workflowStepRuns.issueId), eq(issues.companyId, input.companyId)))
    .where(and(
      eq(workflowStepRuns.workflowRunId, input.runId),
      inArray(workflowStepRuns.status, NON_TERMINAL_STEP_RUN_STATUSES),
    ));
  if (openSteps.length === 0) return false;
  const issueIds = Array.from(new Set(openSteps.flatMap((step) => (step.issueId ? [step.issueId] : []))));
  const linkedRuns = await db
    .selectDistinct({ agentId: heartbeatRuns.agentId, status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      or(
        inArray(heartbeatRuns.workflowStepRunId, openSteps.map((step) => step.id)),
        ...(issueIds.length > 0
          ? [inArray(heartbeatRuns.issueId, issueIds), inArray(sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId')`, issueIds)]
          : []),
      ),
    ));
  if (linkedRuns.some((run) => run.status === "queued" || run.status === "running")) return true;
  const agentIds = Array.from(new Set([
    ...openSteps.flatMap((step) => (step.assigneeAgentId ? [step.assigneeAgentId] : [])),
    ...linkedRuns.map((run) => run.agentId),
  ]));
  if (agentIds.length === 0) return false;
  const [busyRun] = await db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      inArray(heartbeatRuns.agentId, agentIds),
      eq(heartbeatRuns.status, "running"),
      gte(heartbeatRuns.updatedAt, new Date(input.now.getTime() - ASSIGNEE_BUSY_FRESH_WINDOW_MS)),
    ))
    .limit(1);
  return Boolean(busyRun);
}

export async function ensureStaleNativeRunBackstop(db: Db, input: {
  readonly companyId: string;
  readonly missionId: string;
  readonly ownerAgentId: string | null;
  readonly ownerActionIssue: { id: string; status: string; title: string | null; identifier: string | null };
  readonly runId: string;
  readonly runStatus: string;
  readonly staleAfterMinutes: number;
  readonly lastObservedAt: Date;
  readonly now?: Date;
  readonly stepRows: ReadonlyArray<{ stepRun: { workflowRunId: string; stepId: string; status: string } }>;
}): Promise<void> {
  // [P0-25 backstop] 활성 step 실행이 없는 stale native run — settlement 쓰기는 reconciler/finalizeRunTerminal
  //   가 소유하고, 여기서는 claim-once 구조화 에스컬레이션(감사 backstop)만 남긴다(workflow_runs 직접 쓰기 금지).
  const now = input.now ?? new Date();
  const latestActivityAt = await resolveNativeWorkflowRunLastActivityAt(db, {
    companyId: input.companyId,
    runId: input.runId,
    fallbackObservedAt: input.lastObservedAt,
  });
  if (latestActivityAt && now.getTime() - latestActivityAt.getTime() < input.staleAfterMinutes * 60_000) {
    return;
  }
  const liveStep = await db.select({ id: workflowStepRuns.id }).from(workflowStepRuns)
    .where(and(eq(workflowStepRuns.workflowRunId, input.runId), await liveStepRunClause(db))).limit(1);
  if (liveStep.length > 0) return;
  // [APPROVAL-GATE-1224] 사람 응답 대기 run 은 backstop 예외 — pending human_wait 단계의 엔진 카드가
  //   pending|resolved 면 재계획/종결 에스컬레이션 카드를 만들지 않는다(같은 공용 면제 조각).
  if (await hasPendingHumanWaitEngineCard(db, { companyId: input.companyId, workflowRunId: input.runId,
    pendingSteps: await db.select({ stepId: workflowStepRuns.stepId, executionGeneration: workflowStepRuns.executionGeneration })
      .from(workflowStepRuns)
      .where(and(eq(workflowStepRuns.workflowRunId, input.runId), eq(workflowStepRuns.status, "pending"))) })) return;
  if (await isStaleRunWaitingOnBusyExecution(db, { companyId: input.companyId, runId: input.runId, now })) return;
  const staleSince = (latestActivityAt ?? input.lastObservedAt).toISOString();
  const perStep = input.stepRows.filter((row) => row.stepRun.workflowRunId === input.runId)
    .map((row) => `${row.stepRun.stepId}:${row.stepRun.status}`).join(",") || "none";
  await ensureDeadTargetHumanEscalation(db, {
    companyId: input.companyId,
    missionId: input.missionId,
    ownerAgentId: input.ownerAgentId,
    loopKey: "stale_native_run",
    anchors: [input.ownerActionIssue],
    ownerActionIssueId: input.ownerActionIssue.id,
    sourceIssueId: null,
    workflowRunId: input.runId,
    failureObservedAt: latestActivityAt ?? input.lastObservedAt,
    now,
    reason: `Native workflow run ${input.runId} is still ${input.runStatus} after ${input.staleAfterMinutes} minutes with no live step execution; terminal settlement stays with the reconciler — this card is the claim-once audit backstop.`,
    evidence: `run=${input.runId} status=${input.runStatus} steps=[${perStep}] staleSince=${staleSince}`,
  });
}
