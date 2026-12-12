// Pre-start unproven workflow cancel: the run was cancelled before it ever started
// (startedAt === null), so it must neither re-block the issue nor alert the operator.
// This module writes ONLY `issues` and `activityLog` (never run/workflow-run status).
import { and, desc, eq, or } from "drizzle-orm";
import { activityLog, issues, type heartbeatRuns } from "@paperwork/db";
import type { FollowupTx } from "./heartbeat-followup-promotion.js";

export const UNPROVEN_WORKFLOW_ATTEMPT_CODE = "heartbeat_workflow_attempt_unproven";

const VALID_ISSUE_STATUSES = new Set([
  "backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled",
]);

/** Strict: `startedAt === undefined` is NOT a never-started proof. */
export function isPrestartUnprovenWorkflowCancel(
  run: { status?: unknown; startedAt?: unknown; error?: unknown },
): boolean {
  return run.status === "cancelled"
    && run.startedAt === null
    && typeof run.error === "string"
    && run.error.trim().toLowerCase() === UNPROVEN_WORKFLOW_ATTEMPT_CODE;
}

/** Pure predicate extracted from releaseIssueExecutionAndPromote's auto-block guard. */
export function shouldAutoBlockFailedOwnerRun(input: {
  run: Pick<typeof heartbeatRuns.$inferSelect, "status" | "errorCode" | "agentId" | "startedAt" | "error">;
  issue: Pick<typeof issues.$inferSelect, "status" | "assigneeAgentId">;
  isOwnerRun: boolean;
}): boolean {
  const { run, issue, isOwnerRun } = input;
  return ["failed", "timed_out", "cancelled"].includes(run.status)
    && isOwnerRun
    && !(run.status === "cancelled" && run.errorCode === "issue_status_blocked")
    && !isPrestartUnprovenWorkflowCancel(run)
    && issue.status === "in_progress"
    && issue.assigneeAgentId === run.agentId;
}

export async function releasePrestartUnprovenCancelIssue(
  tx: FollowupTx,
  input: {
    issue: Pick<typeof issues.$inferSelect, "id" | "companyId" | "status">;
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "agentId">;
  },
): Promise<{ released: boolean; restoredStatus: string | null }> {
  const { issue, run } = input;
  const [started] = await tx.select({ details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, issue.companyId),
    eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, issue.id),
    eq(activityLog.action, "issue.execution_started"),
    eq(activityLog.runId, run.id),
  )).orderBy(desc(activityLog.createdAt)).limit(1);
  const details = started?.details as Record<string, unknown> | null | undefined;
  const prev = typeof details?.previousStatus === "string" ? details.previousStatus : null;
  // Never synthesize a status: without a valid recorded previous status only the locks are cleared.
  const validPrev = prev && VALID_ISSUE_STATUSES.has(prev) ? prev : null;

  const now = new Date();
  const lockClear = {
    checkoutRunId: null, executionRunId: null, executionAgentNameKey: null, executionLockedAt: null, updatedAt: now,
  };
  const ownerLockMatches = or(eq(issues.executionRunId, run.id), eq(issues.checkoutRunId, run.id));
  const returning = { id: issues.id, status: issues.status };

  let updated: { id: string; status: string } | undefined;
  let restoredViaStepA = false;
  if (issue.status === "in_progress" && validPrev) {
    [updated] = await tx.update(issues).set({ ...lockClear, status: validPrev }).where(and(
      eq(issues.id, issue.id), eq(issues.status, "in_progress"), ownerLockMatches,
    )).returning(returning);
    restoredViaStepA = Boolean(updated);
  }
  if (!updated) {
    [updated] = await tx.update(issues).set(lockClear).where(and(
      eq(issues.id, issue.id), ownerLockMatches,
    )).returning(returning);
  }
  // Lock already released or owned by a newer run: no write, no audit row (idempotent).
  if (!updated) return { released: false, restoredStatus: null };

  await tx.insert(activityLog).values({
    companyId: issue.companyId,
    actorType: "system",
    actorId: "heartbeat",
    action: "issue.prestart_cancel_lock_released",
    entityType: "issue",
    entityId: issue.id,
    agentId: run.agentId,
    runId: run.id,
    details: {
      previousStatus: issue.status,
      nextStatus: updated.status,
      restoredFromActivityLog: restoredViaStepA,
      reason: "heartbeat_workflow_attempt_unproven_prestart_cancel",
    },
  });
  return { released: true, restoredStatus: updated.status };
}
