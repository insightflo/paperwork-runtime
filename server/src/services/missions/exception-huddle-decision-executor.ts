import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  agentWakeupRequests, issues, missions, toolDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperclipai/db";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { assertExecutableWakeMissionAdmission } from "../heartbeat-workflow-wake.js";
import { operatorDecisionWriteService } from "../operator-decisions-write.js";
import { normalizeRecord } from "../workflow/dag-metadata-helpers.js";
import { isDeliveryReadbackStep } from "../workflow/delivery-verification-gate.js";
import { loadExecutionDefinition } from "../workflow/execution-definition.js";
import { lockUnreplacedRun } from "../workflow/run-replacement-guard.js";
import { setWorkflowStepRunStatus } from "../workflow/step-status-fencing.js";
import { resumeWorkflowRun } from "../workflow/workflow-store.js";
import { syncWorkflowRunState } from "../workflow/workflow-run-sync-core.js";
import { workflowChildStepIds } from "../workflow/workflow-step-run-maintenance.js";
import { rerunCheckpointStep } from "../workflow/checkpoint-coarse-recovery.js";
import {
  assertMissionOpenForCheckpointReopen, forwardDownstreamStepIds, loadProtectedPublishedStepIds, reopenCheckpointRow,
} from "../workflow/checkpoint-stale-consumer.js";
import { QA_CAP_ACCEPTED_SENTINEL } from "../workflow/control-flow/qa-cap-acceptance-records.js";
import { isStructuralGateStep } from "../workflow/control-flow/structural-gate.js";
import type { ExceptionHuddleExecutionCommand } from "./exception-huddle-executor.js";
import { buildStructuredCardDefinition, classifyNonRestartableFailure } from "./human-card-options-contract.js";
import { TERMINAL_RECOVERY_ACTION_OPTIONS } from "./terminal-recovery-card-options.js";
import { TERMINAL_RESUME_OPTION_DESCRIPTION, TERMINAL_RESUME_OPTION_ID, TERMINAL_RESUME_OPTION_LABEL } from "./terminal-resume-from-decision.js";

const EXECUTED_EVENT = "exception_huddle_decision_executed";
const FAILED_EVENT = "exception_huddle_decision_execution_failed";
const TERMINAL_OUTCOME_EVENTS = [EXECUTED_EVENT, FAILED_EVENT] as const;

const str = z.string().min(1);
const plannedCommandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("retry_existing_step"), createUnblockIssue: z.literal(false), workflowRunId: str, sourceStepId: str, sourceIssueId: z.string().nullable(), guidance: str, rationale: str, forcedByChair: z.boolean(), idempotencyKey: str }),
  z.object({ kind: z.literal("record_waiver_pass"), workflowRunId: str, sourceStepId: str, sourceIssueId: z.string().nullable(), waiverCondition: str, rationale: str, forcedByChair: z.boolean(), idempotencyKey: str }),
  z.object({ kind: z.literal("replan_remaining_steps"), missionId: str, workflowRunId: str, sourceStepId: str, replanSummary: str, rationale: str, forcedByChair: z.boolean(), idempotencyKey: str }),
  z.object({ kind: z.literal("escalate_to_operator"), missionId: str, workflowRunId: str, sourceStepId: str, sourceIssueId: z.string().nullable(), escalationReason: str, rationale: str, forcedByChair: z.boolean(), idempotencyKey: str }),
]);
const plannedPayloadSchema = z.object({ threadId: z.string().uuid(), plan: plannedCommandSchema });

export interface ExecutePlannedExceptionHuddleDecisionResult {
  executed: boolean; alreadyExecuted?: boolean; failed?: boolean;
  kind: ExceptionHuddleExecutionCommand["kind"]; outcomeKey: string;
  detail?: Record<string, unknown>; error?: string;
}

async function recordOutcomeEvent(db: Pick<Db, "insert">, input: {
  companyId: string; missionId: string | null; workflowRunId: string; issueId: string | null; stepRunId?: string | null;
  eventType: typeof EXECUTED_EVENT | typeof FAILED_EVENT; reasonCode: string; outcomeKey: string; payload: Record<string, unknown>; now: Date;
}) {
  await db.insert(workflowTransitionEvents).values({
    companyId: input.companyId, missionId: input.missionId, workflowRunId: input.workflowRunId,
    workflowStepRunId: input.stepRunId ?? null, issueId: input.issueId,
    eventType: input.eventType, layer: "mission_owner_recovery",
    decision: input.reasonCode, reasonCode: input.reasonCode,
    idempotencyKey: input.outcomeKey, payload: input.payload, createdAt: input.now,
  }).onConflictDoNothing();
}

type ExecCtx<K extends ExceptionHuddleExecutionCommand["kind"]> = {
  companyId: string; threadId: string; outcomeKey: string; now: Date;
  plan: Extract<ExceptionHuddleExecutionCommand, { kind: K }>;
};

async function executeRetryExistingStep(db: Db, { companyId, threadId, plan, outcomeKey, now }: ExecCtx<"retry_existing_step">): Promise<Record<string, unknown>> {
  const [run] = await db.select().from(workflowRuns).where(and(eq(workflowRuns.id, plan.workflowRunId), eq(workflowRuns.companyId, companyId))).limit(1);
  if (!run) throw unprocessable("huddle_workflow_run_not_found");
  const def = await loadExecutionDefinition(db, plan.workflowRunId, { requireHistorical: false });
  const [producerRow] = await db.select().from(workflowStepRuns)
    .where(and(eq(workflowStepRuns.workflowRunId, plan.workflowRunId), eq(workflowStepRuns.stepId, plan.sourceStepId))).limit(1);
  if (!producerRow) throw unprocessable("huddle_source_step_not_found");
  const rerun = await rerunCheckpointStep(db, {
    companyId, runId: plan.workflowRunId, stepRunId: producerRow.id, stepId: plan.sourceStepId, steps: def.steps, allowCompletedRerun: true, now,
  });
  if (!rerun) throw unprocessable("huddle_source_step_not_found");

  await db.transaction(async (tx) => {
    const locked = await lockUnreplacedRun(tx as unknown as Db, plan.workflowRunId, companyId);
    if (!locked) throw unprocessable("huddle_workflow_run_not_found");
    const rows = await tx.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, locked.id)).orderBy(workflowStepRuns.id).for("update");
    const reopened = rows.find((r) => r.id === producerRow.id);
    if (reopened) {
      await tx.update(workflowStepRuns).set({
        metadata: { ...normalizeRecord(reopened.metadata), exceptionHuddleGuidance: {
          schemaVersion: 1, threadId, guidance: plan.guidance, rationale: plan.rationale, idempotencyKey: plan.idempotencyKey, appliedAt: now.toISOString(),
        } },
      }).where(eq(workflowStepRuns.id, reopened.id));
    }
    const protectedIds = await loadProtectedPublishedStepIds(tx, { companyId, steps: def.steps, rows });
    const stopAt = new Set([...protectedIds, ...workflowChildStepIds(def.steps)]);
    const downstream = forwardDownstreamStepIds(def.steps, new Set([plan.sourceStepId]), stopAt);
    const stepById = new Map(def.steps.map((s) => [s.id, s]));
    for (const candidate of rows) {
      if (candidate.id === producerRow.id || !downstream.has(candidate.stepId) || stopAt.has(candidate.stepId) || candidate.status !== "failed") continue;
      await reopenCheckpointRow(tx, {
        row: candidate, step: stepById.get(candidate.stepId), action: "rerun_step", reason: "huddle_retry_qa_clear", incrementRetry: false, bumpGeneration: false, now,
      });
    }
    await recordOutcomeEvent(tx, {
      companyId, missionId: locked.missionId, workflowRunId: locked.id, issueId: plan.sourceIssueId, stepRunId: producerRow.id,
      eventType: EXECUTED_EVENT, reasonCode: plan.kind, outcomeKey, now,
      payload: { threadId, planKind: plan.kind, sourceStepId: plan.sourceStepId, retryCount: rerun.retryCount, guidanceApplied: true },
    });
  });

  await syncWorkflowRunState(db, plan.workflowRunId, "mission_owner_recovery");
  return { stepRunId: producerRow.id, retryCount: rerun.retryCount };
}

async function executeRecordWaiverPass(db: Db, { companyId, threadId, plan, outcomeKey, now }: ExecCtx<"record_waiver_pass">): Promise<Record<string, unknown>> {
  const waivedStepRunIds = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const locked = await lockUnreplacedRun(txDb, plan.workflowRunId, companyId);
    if (!locked) throw unprocessable("huddle_workflow_run_not_found");
    await assertMissionOpenForCheckpointReopen(tx, locked);
    const rows = await tx.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, locked.id)).orderBy(workflowStepRuns.id).for("update");
    const def = await loadExecutionDefinition(txDb, locked.id, { requireHistorical: false });
    const companyTools = await tx.select({ name: toolDefinitions.name, adapterConfig: toolDefinitions.adapterConfig })
      .from(toolDefinitions).where(eq(toolDefinitions.companyId, companyId));
    const stepById = new Map(def.steps.map((s) => [s.id, s]));
    const downstream = forwardDownstreamStepIds(def.steps, new Set([plan.sourceStepId]));
    const downstreamFailed = rows.filter((r) => downstream.has(r.stepId) && r.status === "failed");
    const targetRows = downstreamFailed.length > 0 ? downstreamFailed : rows.filter((r) => r.stepId === plan.sourceStepId && r.status === "failed");
    if (targetRows.length === 0) throw unprocessable("huddle_waiver_no_failed_qa_step");

    for (const row of targetRows) {
      const step = stepById.get(row.stepId);
      if (step && (step.capAcceptance === "blocked" || isStructuralGateStep(step) || isDeliveryReadbackStep(step, companyTools))) {
        throw unprocessable("huddle_waiver_blocked_on_structural_gate", { stepId: row.stepId });
      }
    }
    const producerRow = rows.find((r) => r.stepId === plan.sourceStepId && r.status === "completed") ?? null;
    for (const qaRow of targetRows) {
      const nextMeta = {
        ...normalizeRecord(qaRow.metadata),
        exceptionHuddleWaiver: { schemaVersion: 1, threadId, waiverCondition: plan.waiverCondition, rationale: plan.rationale, idempotencyKey: plan.idempotencyKey, appliedAt: now.toISOString() },
        ...(producerRow ? { [QA_CAP_ACCEPTED_SENTINEL]: {
          classification: "nonblocking", limitations: [plan.waiverCondition], acceptedAt: now.toISOString(),
          producerStepId: producerRow.stepId, producerIteration: producerRow.iterationIndex ?? 0,
          heartbeatRunId: null, verdictWorkflowStepRunId: qaRow.id,
        } } : {}),
      };
      const updated = await setWorkflowStepRunStatus(txDb, {
        stepRunId: qaRow.id, status: "completed", expectedStatuses: ["failed"],
        extraConditions: [eq(workflowStepRuns.executionGeneration, qaRow.executionGeneration)],
        patch: { completedAt: now, dispatchReadyAt: qaRow.dispatchReadyAt ?? now, metadata: nextMeta },
      });
      if (!updated) throw conflict("huddle_waiver_step_cas_lost");
    }
    if (locked.status === "failed") {
      const resumed = await resumeWorkflowRun(txDb, locked.id, companyId);
      if (!resumed) throw conflict("huddle_waiver_run_resume_failed");
    }
    await recordOutcomeEvent(tx, {
      companyId, missionId: locked.missionId, workflowRunId: locked.id, issueId: plan.sourceIssueId,
      stepRunId: targetRows[0]!.id, eventType: EXECUTED_EVENT, reasonCode: plan.kind, outcomeKey, now,
      payload: { threadId, planKind: plan.kind, waivedStepIds: targetRows.map((r) => r.stepId), waiverCondition: plan.waiverCondition },
    });
    return targetRows.map((r) => r.id);
  });

  await syncWorkflowRunState(db, plan.workflowRunId, "mission_owner_recovery");
  return { waivedStepRunIds };
}

async function executeReplanRemaining(db: Db, { companyId, threadId, plan, outcomeKey, now }: ExecCtx<"replan_remaining_steps">): Promise<Record<string, unknown>> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const [mission] = await tx.select({ id: missions.id, ownerAgentId: missions.ownerAgentId }).from(missions)
      .where(and(eq(missions.id, plan.missionId), eq(missions.companyId, companyId))).limit(1);
    if (!mission?.ownerAgentId) throw unprocessable("huddle_mission_owner_missing");
    const [planIssue] = await tx.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, companyId), eq(issues.missionId, plan.missionId),
      eq(issues.originKind, "mission_main_executor_plan"), notInArray(issues.status, ["cancelled"]),
    )).orderBy(desc(issues.createdAt)).limit(1);
    const [fallbackIssue] = planIssue ? [planIssue] : await tx.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.missionId, plan.missionId))).orderBy(desc(issues.createdAt)).limit(1);
    const targetIssueId = planIssue?.id ?? fallbackIssue?.id ?? null;
    await assertExecutableWakeMissionAdmission(txDb, { companyId, missionId: plan.missionId, issueId: targetIssueId, workflowRunId: plan.workflowRunId });
    await tx.insert(agentWakeupRequests).values({
      companyId, agentId: mission.ownerAgentId, source: "automation", triggerDetail: "exception_huddle_replan",
      reason: "mission_owner_plan_rework_requested", requestedByActorType: "system", requestedByActorId: null,
      idempotencyKey: `huddle-replan:${plan.idempotencyKey}`, missionId: plan.missionId, issueId: targetIssueId, workflowRunId: plan.workflowRunId,
      payload: { kind: "exception_huddle_replan", threadId, sourceStepId: plan.sourceStepId, replanSummary: plan.replanSummary, rationale: plan.rationale },
    }).onConflictDoNothing();
    await recordOutcomeEvent(tx, {
      companyId, missionId: plan.missionId, workflowRunId: plan.workflowRunId, issueId: targetIssueId,
      eventType: EXECUTED_EVENT, reasonCode: plan.kind, outcomeKey, now,
      payload: { threadId, planKind: plan.kind, targetIssueId, ownerAgentId: mission.ownerAgentId },
    });
    return { targetIssueId, ownerAgentId: mission.ownerAgentId };
  });
}

async function executeEscalateToOperator(db: Db, { companyId, threadId, plan, outcomeKey, now }: ExecCtx<"escalate_to_operator">): Promise<Record<string, unknown>> {
  const [mission] = await db.select({ ownerAgentId: missions.ownerAgentId }).from(missions)
    .where(and(eq(missions.id, plan.missionId), eq(missions.companyId, companyId))).limit(1);
  let hasPublished = false;
  try {
    const def = await loadExecutionDefinition(db, plan.workflowRunId, { requireHistorical: false });
    const rows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, plan.workflowRunId));
    hasPublished = (await loadProtectedPublishedStepIds(db as unknown as Parameters<typeof loadProtectedPublishedStepIds>[0], { companyId, steps: def.steps, rows })).size > 0;
  } catch { hasPublished = false; }
  const failureContext = `${plan.escalationReason}\n${plan.rationale}`;
  const rawOptions = TERMINAL_RECOVERY_ACTION_OPTIONS.filter((o) => o.id !== "reassign-owner").map((o) => ({
    id: o.id, action: o.action, label: o.label, description: o.description, outcomeSummary: o.outcomeSummary,
  }));
  if (!hasPublished && !classifyNonRestartableFailure(failureContext)) {
    rawOptions.unshift({
      id: TERMINAL_RESUME_OPTION_ID, action: "resume_run", label: TERMINAL_RESUME_OPTION_LABEL,
      description: TERMINAL_RESUME_OPTION_DESCRIPTION, outcomeSummary: "중단된 워크플로 실행을 재개합니다.",
    });
  }
  const { definition } = buildStructuredCardDefinition(rawOptions, { actorType: "system", workflowRunId: plan.workflowRunId, failureContext });
  const actor = mission?.ownerAgentId ? { type: "agent" as const, id: mission.ownerAgentId } : { type: "user" as const, id: "system" };
  const created = await operatorDecisionWriteService(db).create(companyId, {
    schemaVersion: 1, requestKey: `huddle-escalate:${threadId}`, priority: "high", interactionType: "single_select",
    title: `Exception huddle escalation (${plan.sourceStepId})`.slice(0, 200),
    description: `${plan.escalationReason}\n\nRationale: ${plan.rationale}`.slice(0, 4000),
    sourceType: "exception_huddle_escalation", sourceId: threadId,
    sourceContext: { missionId: plan.missionId, workflowId: null, workflowRunId: plan.workflowRunId, artifactRefs: [] },
    issueId: plan.sourceIssueId, continuationMode: plan.sourceIssueId ? "issue_current_assignee" : "none",
    definition: {
      ...definition,
      humanReview: {
        schemaVersion: "human-review-v1", decisionSubject: `Exception huddle escalated step ${plan.sourceStepId}`.slice(0, 300),
        evidence: [{ label: "Exception huddle thread", href: `/issues/${plan.sourceIssueId ?? plan.workflowRunId}`, location: `workflowRun ${plan.workflowRunId}`, description: plan.escalationReason.slice(0, 1000) }],
        interpretation: `${plan.escalationReason} — ${plan.rationale}`.slice(0, 4000),
        impact: { ifApproved: "Applies the chosen recovery action.", ifRejected: "Workflow remains paused pending manual action.", ifWrong: "May retry or replan unnecessarily." },
        unresolvedFacts: [], questions: ["Which recovery option should proceed?"], recommendedNextStep: "Select one recovery action.", requiredReviewer: "human-operator",
      },
    },
  }, actor);
  await recordOutcomeEvent(db, {
    companyId, missionId: plan.missionId, workflowRunId: plan.workflowRunId, issueId: plan.sourceIssueId,
    eventType: EXECUTED_EVENT, reasonCode: plan.kind, outcomeKey, now,
    payload: { threadId, planKind: plan.kind, operatorDecisionId: created.decision.id },
  });
  return { operatorDecisionId: created.decision.id };
}

export async function executePlannedExceptionHuddleDecision(
  db: Db,
  input: { companyId: string; threadId: string; plan: ExceptionHuddleExecutionCommand; now?: Date },
): Promise<ExecutePlannedExceptionHuddleDecisionResult> {
  const now = input.now ?? new Date();
  const outcomeKey = `huddle-exec-outcome:${input.plan.idempotencyKey}`;
  const [existing] = await db.select({ eventType: workflowTransitionEvents.eventType }).from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.idempotencyKey, outcomeKey),
      inArray(workflowTransitionEvents.eventType, [...TERMINAL_OUTCOME_EVENTS]))).limit(1);
  if (existing) return { executed: false, alreadyExecuted: true, failed: existing.eventType === FAILED_EVENT, kind: input.plan.kind, outcomeKey };
  try {
    const ctx = { companyId: input.companyId, threadId: input.threadId, outcomeKey, now };
    let detail: Record<string, unknown>;
    if (input.plan.kind === "retry_existing_step") detail = await executeRetryExistingStep(db, { ...ctx, plan: input.plan });
    else if (input.plan.kind === "record_waiver_pass") detail = await executeRecordWaiverPass(db, { ...ctx, plan: input.plan });
    else if (input.plan.kind === "replan_remaining_steps") detail = await executeReplanRemaining(db, { ...ctx, plan: input.plan });
    else detail = await executeEscalateToOperator(db, { ...ctx, plan: input.plan });
    return { executed: true, kind: input.plan.kind, outcomeKey, detail };
  } catch (err) {
    if (err instanceof HttpError && (err.status === 409 || err.status === 422)) {
      await recordOutcomeEvent(db, {
        companyId: input.companyId, missionId: "missionId" in input.plan ? input.plan.missionId : null,
        workflowRunId: input.plan.workflowRunId, issueId: "sourceIssueId" in input.plan ? input.plan.sourceIssueId : null,
        eventType: FAILED_EVENT, reasonCode: err.message, outcomeKey, now,
        payload: { threadId: input.threadId, planKind: input.plan.kind, error: err.message },
      });
      return { executed: false, failed: true, kind: input.plan.kind, outcomeKey, error: err.message };
    }
    throw err;
  }
}

export async function sweepPendingExceptionHuddleDecisions(db: Db, scope: { companyId?: string }, now = new Date()): Promise<number> {
  const pendingRows = await db.select({ companyId: workflowTransitionEvents.companyId, payload: workflowTransitionEvents.payload })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.eventType, "exception_huddle_decision_planned"),
      ...(scope.companyId ? [eq(workflowTransitionEvents.companyId, scope.companyId)] : []),
      sql`not exists (select 1 from workflow_transition_events oe where oe.company_id = ${workflowTransitionEvents.companyId} and oe.idempotency_key = ('huddle-exec-outcome:' || ${workflowTransitionEvents.idempotencyKey}) and oe.event_type in ('exception_huddle_decision_executed', 'exception_huddle_decision_execution_failed'))`,
    )).orderBy(asc(workflowTransitionEvents.createdAt)).limit(25);
  let executedCount = 0;
  for (const row of pendingRows) {
    const parsed = plannedPayloadSchema.safeParse(row.payload);
    if (!parsed.success) continue;
    const res = await executePlannedExceptionHuddleDecision(db, { companyId: row.companyId, threadId: parsed.data.threadId, plan: parsed.data.plan, now });
    if (res.executed) executedCount += 1;
  }
  return executedCount;
}
