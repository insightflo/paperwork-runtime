import { and, desc, eq } from "drizzle-orm";
import { issues, workflowStepRuns, type Db } from "@paperclipai/db";
import { readNonEmptyString } from "./heartbeat-run-context.js";

export const TURN_BUDGET_EXCEEDED_ERROR_CODE = "turn_budget_exceeded" as const;
export const NO_PROGRESS_LOOP_ERROR_CODE = "no_progress_loop" as const;
export const TURN_BUDGET_CONTINUATION_COUNT_KEY = "turnBudgetContinuationCount" as const;
export const TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY = "turnBudgetContinuationOfRunId" as const;

export type HeartbeatFailureAutoRetryDecision =
  | { action: "continue_once"; reason: "turn_budget_resume" }
  | {
      action: "block";
      reason:
        | "no_progress_loop"
        | "turn_budget_retry_exhausted"
        | "turn_budget_missing_session_checkpoint";
    }
  | { action: "not_applicable" };

function continuationCount(context: Record<string, unknown> | null | undefined): number {
  const raw = context?.[TURN_BUDGET_CONTINUATION_COUNT_KEY];
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

export function turnBudgetContinuationCount(context: Record<string, unknown> | null | undefined): number {
  return continuationCount(context);
}

export function evaluateHeartbeatFailureAutoRetryPolicy(input: {
  errorCode: string | null;
  sessionIdAfter?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
}): HeartbeatFailureAutoRetryDecision {
  if (input.errorCode === NO_PROGRESS_LOOP_ERROR_CODE) {
    return { action: "block", reason: "no_progress_loop" };
  }
  if (input.errorCode !== TURN_BUDGET_EXCEEDED_ERROR_CODE) {
    return { action: "not_applicable" };
  }
  if (continuationCount(input.contextSnapshot) >= 1) {
    return { action: "block", reason: "turn_budget_retry_exhausted" };
  }
  if (!readNonEmptyString(input.sessionIdAfter)) {
    return { action: "block", reason: "turn_budget_missing_session_checkpoint" };
  }
  return { action: "continue_once", reason: "turn_budget_resume" };
}

/** Display/session context only. Typed producer identity is validated separately from the original wake. */
export async function retryContext(db: Db, companyId: string, issueId: string | null, context: Record<string, unknown>) {
  let missionId = readNonEmptyString(context.missionId);
  let workflowRunId = readNonEmptyString(context.workflowRunId);
  let stepId = readNonEmptyString(context.workflowStepId) ?? readNonEmptyString(context.stepId);
  if (issueId && (!missionId || !workflowRunId || !stepId)) {
    const row = await db.select({ missionId: issues.missionId, workflowRunId: workflowStepRuns.workflowRunId, stepId: workflowStepRuns.stepId })
      .from(issues).leftJoin(workflowStepRuns, eq(workflowStepRuns.issueId, issues.id))
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
      .orderBy(desc(workflowStepRuns.startedAt), desc(workflowStepRuns.completedAt)).limit(1).then(rows => rows[0] ?? null);
    missionId = missionId ?? row?.missionId ?? null;
    workflowRunId = workflowRunId ?? row?.workflowRunId ?? null;
    stepId = stepId ?? row?.stepId ?? null;
  }
  return { missionId, workflowRunId, stepId };
}
