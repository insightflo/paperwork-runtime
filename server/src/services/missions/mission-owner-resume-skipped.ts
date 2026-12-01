// [P0-18] owner_execute 의 resume_skipped_downstream 실행/투영. 생산자 native retry 가 아니라
// workflow skipped-downstream helper 의 단일 종결권한 소비에만 연결한다.
import { and, eq } from "drizzle-orm";
import { workflowRuns, workflowStepRuns, workflowRecoveryAuthorities, type Db } from "@paperclipai/db";
import type { MissionOwnerExecuteRequest } from "@paperclipai/shared/validators/mission-owner-authority";
import type { OwnerExecutionContext, OwnerActionResult } from "./mission-owner-execute.js";
import { loadAppliedPayload, recordAppliedEvent } from "./mission-owner-execution-state.js";
import { resumeSkippedDownstream } from "../workflow/skipped-downstream-resume.js";

const evidence = (authorityId: string | null, runId: string, stepRunId: string) => [{
  kind: "authority" as const, recordId: authorityId ?? "", workflowRunId: runId, stepRunId,
  executionGeneration: null, requestId: null,
}];

function actionTarget(request: MissionOwnerExecuteRequest) {
  if (request.action.operation !== "resume_skipped_downstream") throw new Error("invalid_operation");
  return request.action.target;
}

export async function projectOwnerSkippedDownstreamResult(
  db: Db, companyId: string, missionId: string, actionId: string,
): Promise<OwnerActionResult> {
  const base = { schemaVersion: 1 as const, actionId, operation: "resume_skipped_downstream" as const, requiredAction: null };
  const applied = await loadAppliedPayload(db, companyId, actionId);
  if (!applied) return { ...base, state: "blocked", reasonCode: "action_not_applied",
    evidence: [{ kind: "heartbeat", recordId: actionId, workflowRunId: null, stepRunId: null, executionGeneration: null, requestId: null }] };
  const runId = typeof applied.workflowRunId === "string" ? applied.workflowRunId : "";
  const stepRunId = typeof applied.stepRunId === "string" ? applied.stepRunId : "";
  const authorityId = typeof applied.authorityId === "string" ? applied.authorityId : null;
  const [row] = await db.select({ stepRun: workflowStepRuns, run: workflowRuns }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(and(eq(workflowStepRuns.id, stepRunId), eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId))).limit(1);
  if (!row) return { ...base, state: "needs_evidence", reasonCode: "attempt_record_missing", evidence: evidence(authorityId, runId, stepRunId) };
  const [authority] = authorityId ? await db.select().from(workflowRecoveryAuthorities)
    .where(and(eq(workflowRecoveryAuthorities.id, authorityId), eq(workflowRecoveryAuthorities.companyId, companyId))).limit(1) : [];
  if (!authority || authority.recoveryKind !== "manual_resume"
    || authority.resultingAuthorityVersion !== row.run.dispatchAuthorityVersion
    || row.stepRun.status !== "completed"
    || row.stepRun.executionGeneration !== applied.executionGeneration) {
    return { ...base, state: "superseded", reasonCode: "attempt_superseded", evidence: evidence(authorityId, runId, stepRunId) };
  }
  return { ...base, state: "resolved", reasonCode: null, evidence: evidence(authorityId, runId, stepRunId) };
}

/** Executes once through the workflow helper; replay after commit records the missing applied receipt without a second bump. */
export async function executeOwnerSkippedDownstreamResume(
  context: OwnerExecutionContext,
  request: MissionOwnerExecuteRequest,
  actionId: string,
  validateIntent: (tx: Db) => Promise<boolean>,
): Promise<OwnerActionResult> {
  const target = actionTarget(request);
  const result = await resumeSkippedDownstream(context.db, {
    companyId: context.companyId,
    missionId: request.missionId,
    runId: target.workflowRunId,
    upstreamStepRunId: target.stepRunId,
    terminalDecisionId: request.action.operation === "resume_skipped_downstream" ? request.action.terminalDecisionId : "",
    expectedAuthorityVersion: target.expectedAuthorityVersion,
    expectedExecutionGeneration: target.expectedExecutionGeneration,
    expectedDispatchRequestId: target.failedDispatchRequestId,
    requestReference: `mission-owner-execute:${actionId}`,
    requestedBy: "mission_owner_execute",
    ownerAgentId: context.agentId,
    now: new Date(),
    validateIntent,
  });
  if (result.kind === "refused") return { schemaVersion: 1, actionId, operation: "resume_skipped_downstream",
    state: "blocked", reasonCode: result.reasonCode, evidence: evidence(null, target.workflowRunId, target.stepRunId),
    requiredAction: { kind: "board_resume", targetId: target.workflowRunId, reasonCode: result.reasonCode } };
  const [row] = await context.db.select({ stepRun: workflowStepRuns, run: workflowRuns }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(eq(workflowStepRuns.id, target.stepRunId)).limit(1);
  await recordAppliedEvent(context.db, context.companyId, {
    actionId, operation: "resume_skipped_downstream", missionId: request.missionId,
    workflowRunId: target.workflowRunId, stepRunId: target.stepRunId, authorityId: result.authority.id,
    authorityVersion: row?.run.dispatchAuthorityVersion ?? null,
    executionGeneration: row?.stepRun.executionGeneration ?? null,
    dispatchRequestId: row?.stepRun.lastDispatchRequestId ?? null,
  });
  return projectOwnerSkippedDownstreamResult(context.db, context.companyId, request.missionId, actionId);
}
