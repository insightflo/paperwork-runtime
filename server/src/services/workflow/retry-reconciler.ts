// server/src/services/workflow/retry-reconciler.ts
//
// Reconciles delayed workflow step retries. Finds pending step runs with
// workflowRetry metadata whose nextEligibleAt has elapsed and dispatches
// them through normal syncWorkflowRunState.

import type { Db } from "@paperwork/db";
import { eq, and, desc, inArray, or, sql } from "drizzle-orm";
import {
  activityLog, agentWakeupRequests, heartbeatRuns, issues, workflowRuns, workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";
import { isWorkflowRetryDue, readWorkflowRetryMetadata, hasMalformedWorkflowRetry, sanitizeErrorSummary } from "./retry-policy.js";
import {
  COALESCED_NULL_RUN_MAX_AGE_MS, ORPHAN_DISPATCHING_GRACE_MS, isOrphanedDispatchingRetry,
  revertDispatchingRetryToWaiting,
} from "./retry-metadata.js";
import { lifecycleInFlightClause } from "../heartbeat-finalization/lifecycle-active.js";
import { syncWorkflowRunState } from "./dag-engine.js";
import { setWorkflowStepRunStatus } from "./step-status-fencing.js";
import { updateWorkflowRunStatus } from "./workflow-store.js";
import { reconcileReplacementStarts } from "./replacement-start-reconciler.js";
import { reconcileAcceptedToolRecoveries } from "./tool-recovery-delivery.js";
import type { ReconciliationResult } from "./reconciler.js";

type DueRetryCandidate = {
  stepRunId: string; workflowRunId: string; companyId: string; issueId: string | null;
  retryNumber: number; sourceRequestId: string | null;
};
type DueRetryCurrentRow = {
  stepRunId: string; workflowRunId: string; status: string; retryCount: number; metadata: unknown;
  lastDispatchRequestId: string | null; lastDispatchAcceptedAt: Date | null; startedAt: Date | null; completedAt: Date | null;
  issueId: string | null; executionGeneration: number;
};

export function classifyDueWorkflowRetryRelease(
  candidate: DueRetryCandidate,
  current: DueRetryCurrentRow | undefined,
): ReconciliationResult["action"] {
  if (!current) return "failed";
  if (current.workflowRunId !== candidate.workflowRunId) return "failed";
  if (current.retryCount !== candidate.retryNumber) return "failed";

  const retry = readWorkflowRetryMetadata(
    (current.metadata as Record<string, unknown> | null)?.workflowRetry,
  );
  if (current.status === "pending") {
    if (retry?.retryNumber === candidate.retryNumber && retry.state === "waiting") {
      return "skipped";
    }
    if (retry?.retryNumber === candidate.retryNumber && retry.state === "dispatching") {
      return "recovered";
    }
    return "failed";
  }

  const hasNewExecutionEvidence = Boolean(
    current.lastDispatchRequestId
    && current.lastDispatchRequestId !== candidate.sourceRequestId
    && (current.lastDispatchAcceptedAt || current.startedAt || current.completedAt),
  );
  if (!hasNewExecutionEvidence) return "failed";
  if (current.status === "running" || current.status === "completed") return "recovered";
  return "failed";
}

type OrphanDispatchingRow = {
  stepRunId: string; workflowRunId: string; companyId: string; status: string;
  issueId: string | null; retryCount: number; executionGeneration: number; metadata: unknown;
  lastDispatchAcceptedAt: Date | null;
};

async function orphanAgeInput(
  db: Db,
  row: Pick<OrphanDispatchingRow, "metadata" | "lastDispatchAcceptedAt">,
  companyId: string,
  stepRunId: string,
) {
  const meta = row.metadata as Record<string, unknown> | null;
  let latestWakeCreatedAt: Date | null = null;
  if (meta?.workflowRetryDispatchingAt == null && row.lastDispatchAcceptedAt == null) {
    const [wake] = await db.select({ createdAt: agentWakeupRequests.createdAt }).from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.workflowStepRunId, stepRunId)))
      .orderBy(desc(agentWakeupRequests.createdAt)).limit(1);
    latestWakeCreatedAt = wake?.createdAt ?? null;
  }
  return { metadata: row.metadata, lastDispatchAcceptedAt: row.lastDispatchAcceptedAt, latestWakeCreatedAt };
}

async function hasLiveRetryExecutionSignal(db: Db, input: {
  companyId: string; stepRunId: string; issueId: string | null; now: Date;
}): Promise<boolean> {
  const inFlight = await lifecycleInFlightClause(db);
  const heartbeatScopes = [eq(heartbeatRuns.workflowStepRunId, input.stepRunId)];
  if (input.issueId) heartbeatScopes.push(eq(heartbeatRuns.issueId, input.issueId));
  const [liveHeartbeat] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), or(...heartbeatScopes), inFlight,
  )).limit(1);
  if (liveHeartbeat) return true;

  const wakeScopes = [eq(agentWakeupRequests.workflowStepRunId, input.stepRunId)];
  if (input.issueId) wakeScopes.push(eq(agentWakeupRequests.issueId, input.issueId));
  const nullRunCutoff = new Date(input.now.getTime() - COALESCED_NULL_RUN_MAX_AGE_MS);
  const liveWakeClause = sql`(
    ${agentWakeupRequests.status} in ('queued', 'claimed', 'deferred_issue_execution')
    or (
      ${agentWakeupRequests.status} = 'coalesced'
      and (
        (${agentWakeupRequests.runId} is not null and exists (
          select 1 from heartbeat_runs where id = ${agentWakeupRequests.runId} and ${inFlight}
        ))
        or (${agentWakeupRequests.runId} is null and ${agentWakeupRequests.createdAt} > ${nullRunCutoff.toISOString()})
      )
    )
  )`;
  const [liveWake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId),
    or(...wakeScopes),
    inArray(agentWakeupRequests.status, ["queued", "claimed", "deferred_issue_execution", "coalesced"]),
    liveWakeClause,
  )).limit(1);
  return Boolean(liveWake);
}

function clearOrphanedDispatchingRetryMetadata(metadata: unknown): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const next = { ...(metadata as Record<string, unknown>) };
  delete next.workflowRetry;
  delete next.workflowRetryDispatchingAt;
  return next;
}

/** [S1-17] Issue states in which a running step's lost dispatching retry can be
 *  re-woken directly by the next due-retry pass: workflow-step-wake admits todo, the
 *  promoted execution leaves in_progress, and a backlog issue was never started, so a
 *  return to waiting can never be lost again from it.
 *  [S1-18 rework] Every other issue state (done, blocked, cancelled, in_review) is first
 *  settled through syncWorkflowRunState, so the sync's own issue-state rules complete or
 *  fail the step (and run the counted retry/exhaustion path) where they can.
 *  [round 3] An orphan that survives that sync is ended as one counted failure
 *  (endLostRetryAttempt); a step that has an issue never just loses its retry mark. Only
 *  a running step without an issue keeps the legacy `cleared` outcome, because no issue
 *  state can ever settle it. */
const RETURNABLE_ISSUE_STATUSES = new Set(["backlog", "todo", "in_progress"]);

/** [S1-18 + S1-25 round 3] A lost dispatching retry of one number returns to waiting at
 *  most this many times; the next loss ends the attempt as one counted failure. */
const MAX_ORPHANED_RETRY_RETURNS = 3;

const LOST_ATTEMPT_EVENT = "workflow_retry_lost_attempt_failed";
const LOST_ATTEMPT_ERROR_SUMMARY = "retry_run_lost";
const ENDED_RUN_STATUSES = new Set(["failed", "cancelled", "timed_out", "succeeded"]);

/** [S1-35 rule 2] END of a due waiting retry whose issue was cancelled: the step's
 *  error summary, the transition event type and the reconciliation reason. */
const CANCELLED_WAIT_EVENT = "workflow_retry_issue_cancelled";
const CANCELLED_WAIT_ERROR_SUMMARY = "retry_issue_cancelled";
const ENDED_CANCELLED_WAIT_REASON = "due workflow retry ended after its issue was cancelled";

/** Durable dispatch token for the revert event key. Read from the LOCKED step row so two
 *  reconcilers of one loss compute the same key, while a second loss of the same retry
 *  number and generation (a new markRetryDispatching write) produces a different one.
 *  Fallback order matches isOrphanedDispatchingRetry: workflowRetryDispatchingAt, then
 *  lastDispatchAcceptedAt, else "legacy". */
function orphanRevertDispatchToken(stepRun: typeof workflowStepRuns.$inferSelect): string {
  const dispatchingAt = (stepRun.metadata as Record<string, unknown> | null)?.workflowRetryDispatchingAt;
  if (typeof dispatchingAt === "string" && dispatchingAt.length > 0) return dispatchingAt;
  if (stepRun.lastDispatchAcceptedAt) return stepRun.lastDispatchAcceptedAt.toISOString();
  return "legacy";
}

async function readIssueStatusWithoutLock(db: Db, companyId: string, issueId: string): Promise<string | null> {
  // No FOR UPDATE: the promotion locks issue before step, so locking the issue after the
  // step row here would invert the established lock order (Gate-1).
  const [issue] = await db.select({ status: issues.status }).from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).limit(1);
  return issue?.status ?? null;
}

/**
 * [S1-18 + S1-25 round 3] Number of returns this step row has already recorded for one
 * retry number: the `workflow_retry_dispatching_orphan_reverted` events of this step,
 * execution generation and iteration (missing payload iterationIndex counts as 0).
 * Only a counted return may start the same number again, so this is the bound.
 */
async function countOrphanedRetryReturns(
  db: Db,
  step: Pick<typeof workflowStepRuns.$inferSelect, "id" | "executionGeneration" | "iterationIndex">,
  retryNumber: number,
): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowStepRunId, step.id),
    eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_reverted"),
    eq(workflowTransitionEvents.executionGeneration, step.executionGeneration),
    sql`${workflowTransitionEvents.payload}->>'retryNumber' = ${String(retryNumber)}`,
    sql`coalesce(${workflowTransitionEvents.payload}->>'iterationIndex', '0') = ${String(step.iterationIndex ?? 0)}`,
  ));
  return row?.n ?? 0;
}

/** True when the heartbeat run named by an issue lock field has ended (or is gone), so
 *  END may clear the field: a live run keeps its claim. */
async function heartbeatRunEnded(db: Db, runId: string | null): Promise<boolean> {
  if (!runId) return false;
  const [row] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId)).limit(1);
  return !row || ENDED_RUN_STATUSES.has(row.status);
}

/**
 * [S1-18 + S1-25 round 3, rule 3] END: one transaction turns a lost attempt into the
 *  state of every ordinary failed attempt — step `failed`, issue `blocked`, run
 *  `running` — so the ordinary retry pass of the next sync does the counting.
 *
 * Lock order: the workflow run FOR UPDATE first (this transaction holds nothing while
 * it waits), then issue and step FOR UPDATE SKIP LOCKED. A row somebody else already
 * holds makes END give up for this pass instead of waiting, so it never waits while it
 * holds a row and cannot be part of a lock cycle. Under the locks everything is checked
 * again: run running, step pending/running with the same issue, still an orphan,
 * nothing live, and rule 1 no longer applying (if it does: change nothing). A `done`
 * issue younger than the late-evidence grace (the later of its completion and the
 * newest finished run of this step or issue) also changes nothing.
 *
 * [acceptance C] `settledIssueStatus` is the issue status for which rule 2's settle sync
 * has just run in this pass (`null` when no sync ran — a returnable issue at the limit,
 * which goes straight to rule 3). The sync decision came from an UNLOCKED issue read,
 * so it is re-checked here under the locks: when the locked issue status is not
 * returnable and is not the status the sync ran for, rule 2's mandatory sync for the
 * new state has not run, and END acting now would skip it — turning, for instance, a
 * recoverable done step into a counted failure. END changes nothing and returns false;
 * the next pass reads the new state and settles it through the sync first.
 *
 * The run's startedAt is refreshed in the same commit so neither the 5-minute deadlock
 * check nor the 60-minute stuck check can end the run between this commit and the
 * counting sync (the retry scheduler does the same for the same reason).
 */
async function endLostRetryAttempt(
  db: Db,
  candidate: OrphanDispatchingRow,
  now: Date,
  settledIssueStatus: string | null,
): Promise<boolean> {
  const issueId = candidate.issueId;
  if (!issueId) return false;
  return db.transaction(async (rootTx) => {
    const tx = rootTx as unknown as Db;
    const [run] = await tx.select({ status: workflowRuns.status }).from(workflowRuns)
      .where(and(eq(workflowRuns.id, candidate.workflowRunId), eq(workflowRuns.companyId, candidate.companyId)))
      .for("update").limit(1);
    if (run?.status !== "running") return false;
    const [issue] = await tx.select().from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, candidate.companyId)))
      .for("update", { skipLocked: true }).limit(1);
    if (!issue) return false;
    const [stepRun] = await tx.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.id, candidate.stepRunId))
      .for("update", { skipLocked: true }).limit(1);
    if (!stepRun || stepRun.issueId !== issue.id
      || (stepRun.status !== "pending" && stepRun.status !== "running")) return false;
    const retry = readWorkflowRetryMetadata((stepRun.metadata as Record<string, unknown> | null)?.workflowRetry);
    if (!retry || retry.state !== "dispatching"
      || !isOrphanedDispatchingRetry(await orphanAgeInput(tx, stepRun, candidate.companyId, stepRun.id), now)) return false;
    if (await hasLiveRetryExecutionSignal(tx, {
      companyId: candidate.companyId, stepRunId: stepRun.id, issueId: issue.id, now,
    })) return false;
    const returns = await countOrphanedRetryReturns(tx, stepRun, retry.retryNumber);
    // Rule 1 applies under the locks (the unlocked picture was stale): change nothing.
    if ((stepRun.status === "pending" || RETURNABLE_ISSUE_STATUSES.has(issue.status))
      && returns < MAX_ORPHANED_RETRY_RETURNS) return false;
    // Rule 2's settle sync has run for `settledIssueStatus` only. A locked issue status
    // that is non-returnable and different from it means the unlocked read that decided
    // the sync was stale: the sync that must settle the new state first has not run for
    // it, so END changes nothing and the next pass settles the new state (acceptance C).
    if (settledIssueStatus !== issue.status && !RETURNABLE_ISSUE_STATUSES.has(issue.status)) return false;
    if (issue.status === "done") {
      // The grace for late evidence: the newest proof of when this attempt itself ended.
      const [latestFinished] = await tx.select({ finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, candidate.companyId),
        or(eq(heartbeatRuns.workflowStepRunId, stepRun.id), eq(heartbeatRuns.issueId, issue.id)),
        sql`${heartbeatRuns.finishedAt} is not null`,
      )).orderBy(desc(heartbeatRuns.finishedAt)).limit(1);
      const sinceMs = Math.max(
        issue.completedAt?.getTime() ?? 0,
        latestFinished?.finishedAt?.getTime() ?? 0,
      );
      if (now.getTime() - sinceMs < ORPHAN_DISPATCHING_GRACE_MS) return false;
    }

    // The issue: blocked, its completion gone. A cancelled issue stays cancelled and a
    // blocked one is already where END puts it; lock fields naming an ended run are
    // cleared so the next number can start and claim the issue.
    const checkoutRunEnded = await heartbeatRunEnded(tx, issue.checkoutRunId);
    const executionRunEnded = await heartbeatRunEnded(tx, issue.executionRunId);
    await tx.update(issues).set({
      ...(issue.status !== "blocked" && issue.status !== "cancelled"
        ? { status: "blocked", completedAt: null } : {}),
      ...(checkoutRunEnded ? { checkoutRunId: null } : {}),
      ...(executionRunEnded ? { executionRunId: null, executionAgentNameKey: null, executionLockedAt: null } : {}),
      updatedAt: now,
    }).where(eq(issues.id, issue.id));
    // The step: failed with the retry mark and retryCount unchanged — the ordinary retry
    // pass of the next sync counts the attempt (schedule or exhaustion).
    await setWorkflowStepRunStatus(tx, {
      stepRunId: stepRun.id,
      status: "failed",
      patch: {
        completedAt: now,
        lastDispatchErrorAt: now,
        lastDispatchErrorSummary: LOST_ATTEMPT_ERROR_SUMMARY,
      },
      expectedStatuses: [stepRun.status],
    });
    // Refreshes startedAt through the designated workflow-run writer (the run-status write
    // chokepoint); the status is `running` already, checked under this transaction's lock.
    await updateWorkflowRunStatus(tx, candidate.workflowRunId, "running");
    // One event for the record only; the idempotency key covers a second pass that sees
    // the same loss again (same dispatch token from the locked step row).
    await tx.insert(workflowTransitionEvents).values({
      companyId: candidate.companyId, workflowRunId: stepRun.workflowRunId,
      workflowStepRunId: stepRun.id, issueId: issue.id,
      executionGeneration: stepRun.executionGeneration,
      eventType: LOST_ATTEMPT_EVENT, layer: "workflow_retry",
      fromStatus: stepRun.status, toStatus: "failed", decision: "fail",
      reason: issue.status === "done" ? "attempt_ended_without_required_evidence" : "retry_run_lost",
      reasonCode: LOST_ATTEMPT_EVENT,
      idempotencyKey: `workflow-retry-lost-attempt:${stepRun.id}:${retry.retryNumber}:${stepRun.executionGeneration}:${orphanRevertDispatchToken(stepRun)}`,
      payload: {
        retryNumber: retry.retryNumber, maxRetries: retry.maxRetries, returns,
        issueStatus: issue.status, iterationIndex: stepRun.iterationIndex ?? 0,
      },
    }).onConflictDoNothing();
    await tx.insert(activityLog).values({
      companyId: candidate.companyId, actorType: "system", actorId: "workflow-retry",
      action: "workflow.retry_lost_attempt_failed", entityType: "workflow_step_run",
      entityId: stepRun.id,
      details: {
        workflowRunId: stepRun.workflowRunId, issueId: issue.id,
        retryNumber: retry.retryNumber, maxRetries: retry.maxRetries,
        iterationIndex: stepRun.iterationIndex ?? 0, reasonCode: LOST_ATTEMPT_EVENT,
      },
    });
    return true;
  });
}

/**
 * [S1-35 rule 2] END of a due waiting retry whose issue was cancelled: one transaction
 * turns the unstartable wait into one ordinary failed attempt — step `failed` with the
 * error summary `retry_issue_cancelled`, the mark removed, retryCount kept, the run's
 * startedAt refreshed. The issue itself is NOT changed. No new end path is introduced:
 * the run converges through the ordinary finalizer, deadlock and stuck checks, and the
 * retry pass refuses a cancelled issue from now on (rule 1), so no further number is
 * scheduled for this attempt.
 *
 * Lock order follows endLostRetryAttempt: the workflow run FOR UPDATE first (this
 * transaction holds nothing while it waits), then the issue and the step FOR UPDATE
 * SKIP LOCKED. Under the locks everything is checked again: run running, issue
 * cancelled, step pending with the SAME waiting mark observed after the sync (retry
 * number, execution generation, nextEligibleAt), still due, and no live heartbeat or
 * open wake — anything else belongs to another attempt and changes nothing here.
 */
async function endWaitingRetryForCancelledIssue(
  db: Db,
  candidate: {
    stepRunId: string; workflowRunId: string; companyId: string; issueId: string;
    retryNumber: number; observedExecutionGeneration: number; observedNextEligibleAt: string;
  },
  now: Date,
): Promise<boolean> {
  return db.transaction(async (rootTx) => {
    const tx = rootTx as unknown as Db;
    const [run] = await tx.select({ status: workflowRuns.status }).from(workflowRuns)
      .where(and(eq(workflowRuns.id, candidate.workflowRunId), eq(workflowRuns.companyId, candidate.companyId)))
      .for("update").limit(1);
    if (run?.status !== "running") return false;
    const [issue] = await tx.select().from(issues)
      .where(and(eq(issues.id, candidate.issueId), eq(issues.companyId, candidate.companyId)))
      .for("update", { skipLocked: true }).limit(1);
    if (!issue || issue.status !== "cancelled") return false;
    const [stepRun] = await tx.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.id, candidate.stepRunId))
      .for("update", { skipLocked: true }).limit(1);
    if (!stepRun || stepRun.status !== "pending" || stepRun.issueId !== issue.id) return false;
    const retry = readWorkflowRetryMetadata((stepRun.metadata as Record<string, unknown> | null)?.workflowRetry);
    if (!retry || retry.state !== "waiting"
      || retry.retryNumber !== candidate.retryNumber
      || retry.nextEligibleAt !== candidate.observedNextEligibleAt
      || stepRun.executionGeneration !== candidate.observedExecutionGeneration
      || !isWorkflowRetryDue(retry, now)) return false;
    if (await hasLiveRetryExecutionSignal(tx, {
      companyId: candidate.companyId, stepRunId: stepRun.id, issueId: issue.id, now,
    })) return false;

    const metadata = (stepRun.metadata as Record<string, unknown> | null) ?? {};
    const cleaned = { ...metadata };
    delete cleaned.workflowRetry;
    delete cleaned.workflowRetryExhaustion;
    delete cleaned.workflowRetryDispatchingAt;
    const failed = await setWorkflowStepRunStatus(tx, {
      stepRunId: stepRun.id,
      status: "failed",
      patch: {
        completedAt: now,
        lastDispatchErrorAt: now,
        lastDispatchErrorSummary: CANCELLED_WAIT_ERROR_SUMMARY,
        metadata: cleaned,
      },
      expectedStatuses: ["pending"],
    });
    if (!failed) return false;
    // Refreshes startedAt through the designated workflow-run writer (the run-status
    // write chokepoint) so neither the 5-minute deadlock check nor the 60-minute stuck
    // check can end the run between this commit and the following counting sync (the
    // retry scheduler and endLostRetryAttempt do the same for the same reason).
    await updateWorkflowRunStatus(tx, candidate.workflowRunId, "running");
    // One event for the record only; the idempotency key covers a concurrent second
    // pass that saw the same waiting mark.
    await tx.insert(workflowTransitionEvents).values({
      companyId: candidate.companyId, workflowRunId: stepRun.workflowRunId,
      workflowStepRunId: stepRun.id, issueId: issue.id,
      executionGeneration: stepRun.executionGeneration,
      eventType: CANCELLED_WAIT_EVENT, layer: "workflow_retry",
      fromStatus: "pending", toStatus: "failed", decision: "fail",
      reason: CANCELLED_WAIT_ERROR_SUMMARY, reasonCode: CANCELLED_WAIT_EVENT,
      idempotencyKey: `workflow-retry-issue-cancelled:${stepRun.id}:${retry.retryNumber}:${stepRun.executionGeneration}:${retry.nextEligibleAt}`,
      payload: {
        retryNumber: retry.retryNumber, maxRetries: retry.maxRetries,
        issueStatus: issue.status, iterationIndex: stepRun.iterationIndex ?? 0,
      },
    }).onConflictDoNothing();
    await tx.insert(activityLog).values({
      companyId: candidate.companyId, actorType: "system", actorId: "workflow-retry",
      action: "workflow.retry_issue_cancelled", entityType: "workflow_step_run",
      entityId: stepRun.id,
      details: {
        workflowRunId: stepRun.workflowRunId, issueId: issue.id,
        retryNumber: retry.retryNumber, maxRetries: retry.maxRetries,
        iterationIndex: stepRun.iterationIndex ?? 0, reasonCode: CANCELLED_WAIT_EVENT,
      },
    });
    return true;
  });
}

/**
 * [S1-18 + S1-25 round 3] One lost dispatching attempt is settled by these rules:
 *
 * 1. RETURN. Fewer than MAX_ORPHANED_RETRY_RETURNS recorded returns and a pending step
 *    (any issue state) or a running step with a returnable issue (todo, in_progress,
 *    backlog): back to waiting as before — the counted returns are the bound.
 * 2. SETTLE. A running step with a done, blocked, cancelled or in_review issue at any
 *    count, and a pending step at the limit with one of those states: the run sync
 *    first, exactly as #1701 does. It completes a done step that has its evidence and
 *    fails the others, which the ordinary retry pass then counts. At the limit with a
 *    returnable issue no sync runs before rule 3. The status the sync ran for is handed
 *    to END (rule 3): it re-checks under its locks that the issue is still returnable or
 *    still that status, and if the unlocked read raced (the issue moved to a different
 *    non-returnable state), END changes nothing and the next pass runs the sync for the
 *    new state first — the settle decision is never trusted past the locks (acceptance C).
 * 3. END. If the same orphan is still there afterwards (or directly at the limit with a
 *    returnable issue), endLostRetryAttempt ends the attempt in one transaction.
 * 4. COUNT. After END the sync runs again in the same pass: its ordinary retry pass
 *    schedules the next number or records the exhaustion.
 * 5. REPAIR. A failed row with an old dispatching mark and an existing issue is repaired
 *    by the sync alone (a thrown sync or a restart after END); a failed row without an
 *    issue, or whose issue row is gone, does nothing at all.
 * 6. A step without an issue, or whose issue row is gone, keeps today's behaviour:
 *    pending returns, running clears the mark.
 *
 * A thrown sync propagates to the caller's per-row catch, which reports the run
 * `failed` and leaves the retry record untouched, so the next pass tries again.
 */
async function settleOrphanedDispatchingRetry(
  db: Db,
  row: OrphanDispatchingRow,
  now: Date,
): Promise<"reverted" | "cleared" | "ended" | null> {
  if (row.issueId) {
    const issueStatus = await readIssueStatusWithoutLock(db, row.companyId, row.issueId);
    if (issueStatus !== null) {
      if (await hasLiveRetryExecutionSignal(db, {
        companyId: row.companyId, stepRunId: row.stepRunId, issueId: row.issueId, now,
      })) return null;
      // Rule 5: only the sync repairs a failed row left by an earlier END.
      if (row.status === "failed") {
        await syncWorkflowRunState(db, row.workflowRunId, "workflow_retry");
        return "ended";
      }
      const [stepRun] = await db.select().from(workflowStepRuns)
        .where(eq(workflowStepRuns.id, row.stepRunId)).limit(1);
      const retry = readWorkflowRetryMetadata((stepRun?.metadata as Record<string, unknown> | null)?.workflowRetry);
      if (!stepRun || !retry) return null;
      const returns = await countOrphanedRetryReturns(db, stepRun, retry.retryNumber);
      const atLimit = returns >= MAX_ORPHANED_RETRY_RETURNS;
      const runningNonReturnable = stepRun.status === "running" && !RETURNABLE_ISSUE_STATUSES.has(issueStatus);
      if (runningNonReturnable || atLimit) {
        // Rule 2: the sync settles what it can before END is attempted. The issue status
        // the sync ran for is handed to END (null when none ran — a returnable issue at
        // the limit): if the issue moved to a different non-returnable state before END's
        // locks, that state's mandatory sync has not run and END must leave it to the
        // next pass (acceptance C).
        let settledIssueStatus: string | null = null;
        if (!RETURNABLE_ISSUE_STATUSES.has(issueStatus)) {
          await syncWorkflowRunState(db, row.workflowRunId, "workflow_retry");
          settledIssueStatus = issueStatus;
        }
        // Rule 3: if the orphan survived the sync (or none ran), end the attempt.
        if (!(await endLostRetryAttempt(db, row, now, settledIssueStatus))) return null;
        // Rule 4: count through the ordinary retry pass of the same pass's sync.
        await syncWorkflowRunState(db, row.workflowRunId, "workflow_retry");
        return "ended";
      }
    } else if (row.status === "failed") {
      // Rule 5: nothing left to repair for a failed row whose issue is gone.
      return null;
    }
  }
  return revertOneOrphanedDispatchingRetry(db, row, now);
}

async function revertOneOrphanedDispatchingRetry(
  db: Db, candidate: OrphanDispatchingRow, now: Date,
): Promise<"reverted" | "cleared" | null> {
  return db.transaction(async (rootTx) => {
    const tx = rootTx as unknown as Db;
    const [run] = await tx.select({ id: workflowRuns.id, status: workflowRuns.status }).from(workflowRuns)
      .where(and(eq(workflowRuns.id, candidate.workflowRunId), eq(workflowRuns.companyId, candidate.companyId)))
      .for("update").limit(1);
    if (!run || run.status !== "running") return null;
    const [stepRun] = await tx.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.id, candidate.stepRunId)).for("update").limit(1);
    if (!stepRun || stepRun.workflowRunId !== candidate.workflowRunId
      || (stepRun.status !== "pending" && stepRun.status !== "running")) return null;
    const retryMeta = readWorkflowRetryMetadata((stepRun.metadata as Record<string, unknown> | null)?.workflowRetry);
    if (!retryMeta || retryMeta.state !== "dispatching"
      || !isOrphanedDispatchingRetry(await orphanAgeInput(tx, stepRun, candidate.companyId, stepRun.id), now)) return null;
    if (await hasLiveRetryExecutionSignal(tx, {
      companyId: candidate.companyId, stepRunId: stepRun.id, issueId: stepRun.issueId, now,
    })) return null;
    const isRunning = stepRun.status === "running";
    // [S1-17 / fk_e729c12a28a4] A running step with a returnable issue goes back to
    // pending + waiting like a pending step, so the lost retry is re-dispatched instead of
    // the step staying running for ever without a run. Only a running step whose issue row is
    // gone (issueStatus null, including no issue at all) keeps the legacy `cleared`
    // outcome — no issue state can ever settle it.
    // [round 3] The locked re-check refuses the return when it no longer fits: a running
    // step whose issue turned non-returnable (rules 2/3 own it now, also when the
    // unlocked read raced), or the return limit of this retry number is already reached.
    const issueStatus = stepRun.issueId
      ? await readIssueStatusWithoutLock(tx, candidate.companyId, stepRun.issueId)
      : null;
    if (issueStatus !== null && (
      (isRunning && !RETURNABLE_ISSUE_STATUSES.has(issueStatus))
      || (await countOrphanedRetryReturns(tx, stepRun, retryMeta.retryNumber)) >= MAX_ORPHANED_RETRY_RETURNS
    )) return null;
    const revertToWaiting = !isRunning || issueStatus !== null;
    const nextMetadata = revertToWaiting
      ? revertDispatchingRetryToWaiting(stepRun.metadata, now)
      : clearOrphanedDispatchingRetryMetadata(stepRun.metadata);
    if (!nextMetadata) return null;
    const updated = await tx.update(workflowStepRuns).set({
      // step-retry-scheduler semantics for running → pending: the lost attempt's start
      // time is cleared so the next attempt records its own.
      ...(isRunning && revertToWaiting ? { status: "pending" as const, startedAt: null, completedAt: null } : {}),
      metadata: nextMetadata,
    }).where(and(
      eq(workflowStepRuns.id, stepRun.id),
      eq(workflowStepRuns.status, stepRun.status),
      eq(workflowStepRuns.retryCount, stepRun.retryCount),
      eq(workflowStepRuns.executionGeneration, stepRun.executionGeneration),
      sql`${workflowStepRuns.metadata} = ${JSON.stringify(stepRun.metadata)}::jsonb`,
    )).returning({ id: workflowStepRuns.id });
    if (updated.length === 0) return null;
    const eventType = revertToWaiting
      ? "workflow_retry_dispatching_orphan_reverted"
      : "workflow_retry_dispatching_orphan_cleared";
    await tx.insert(workflowTransitionEvents).values({
      companyId: candidate.companyId, workflowRunId: stepRun.workflowRunId, workflowStepRunId: stepRun.id,
      issueId: stepRun.issueId, executionGeneration: stepRun.executionGeneration,
      eventType, layer: "workflow_retry",
      fromStatus: stepRun.status, toStatus: isRunning && revertToWaiting ? "pending" : stepRun.status,
      decision: revertToWaiting ? "retry" : "clear",
      reason: revertToWaiting ? "orphaned_dispatching_retry_reverted" : "orphaned_dispatching_retry_cleared",
      reasonCode: eventType,
      idempotencyKey: revertToWaiting
        ? `workflow-retry-dispatching-orphan:${stepRun.id}:${retryMeta.retryNumber}:${stepRun.executionGeneration}:${orphanRevertDispatchToken(stepRun)}`
        : `workflow-retry-dispatching-orphan-cleared:${stepRun.id}:${retryMeta.retryNumber}:${stepRun.executionGeneration}`,
      payload: revertToWaiting
        ? { retryNumber: retryMeta.retryNumber, maxRetries: retryMeta.maxRetries, revertedAt: now.toISOString(), iterationIndex: stepRun.iterationIndex ?? 0 }
        : { retryNumber: retryMeta.retryNumber, maxRetries: retryMeta.maxRetries, clearedAt: now.toISOString() },
    }).onConflictDoNothing();
    return revertToWaiting ? "reverted" : "cleared";
  });
}

async function revertOrphanedDispatchingRetries(db: Db, now: Date): Promise<ReconciliationResult[]> {
  const rows = await db.select({
    stepRunId: workflowStepRuns.id, workflowRunId: workflowStepRuns.workflowRunId, companyId: workflowRuns.companyId,
    status: workflowStepRuns.status, issueId: workflowStepRuns.issueId, retryCount: workflowStepRuns.retryCount,
    executionGeneration: workflowStepRuns.executionGeneration, metadata: workflowStepRuns.metadata,
    lastDispatchAcceptedAt: workflowStepRuns.lastDispatchAcceptedAt,
  }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .where(and(
      // [round 3 rule 5] failed rows with an old dispatching mark are selected too: the
      // sync alone repairs them (a thrown sync or a restart after END).
      inArray(workflowStepRuns.status, ["pending", "running", "failed"]),
      eq(workflowRuns.status, "running"),
      sql`${workflowStepRuns.metadata}->'workflowRetry'->>'state' = 'dispatching'`,
    ));
  const results: ReconciliationResult[] = [];
  for (const row of rows) {
    if (!isOrphanedDispatchingRetry(await orphanAgeInput(db, row, row.companyId, row.stepRunId), now)) continue;
    try {
      // [S1-18 rework / round 3] Rules 1–5 of settleOrphanedDispatchingRetry settle the
      // lost attempt; a thrown sync is reported by the catch below and the record
      // survives for the next pass.
      const outcome = await settleOrphanedDispatchingRetry(db, row, now);
      if (outcome) {
        results.push({
          runId: row.workflowRunId, action: "recovered",
          reason: outcome === "ended"
            ? "lost workflow retry ended as a counted failure"
            : outcome === "cleared"
              ? "orphaned dispatching workflow retry cleared on running step"
              : "orphaned dispatching workflow retry reverted to waiting",
        });
      }
    } catch (err) {
      results.push({ runId: row.workflowRunId, action: "failed", reason: `orphan retry revert error: ${sanitizeErrorSummary(String(err)) ?? "error"}` });
    }
  }
  return results;
}

/**
 * Find all pending step runs with due workflowRetry metadata and dispatch
 * them through normal sync. Called before the generic runnable-step wakeup
 * reconciler so delayed retries are released at the right time.
 */
export async function reconcileDueWorkflowStepRetries(
  db: Db,
  now: Date = new Date(),
): Promise<ReconciliationResult[]> {
  await reconcileReplacementStarts(db);
  await reconcileAcceptedToolRecoveries(db, syncWorkflowRunState);
  const results = await revertOrphanedDispatchingRetries(db, now);
  const candidates = await db
    .select({
      stepRunId: workflowStepRuns.id,
      workflowRunId: workflowStepRuns.workflowRunId,
      companyId: workflowRuns.companyId,
      issueId: workflowStepRuns.issueId,
      status: workflowStepRuns.status,
      metadata: workflowStepRuns.metadata,
    })
    .from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .where(and(
      eq(workflowStepRuns.status, "pending"),
      eq(workflowRuns.status, "running"),
    ));

  const dueByRunId = new Map<string, DueRetryCandidate[]>();
  for (const candidate of candidates) {
    const meta = candidate.metadata as Record<string, unknown> | null;
    if (!meta) continue;
    // MALFORMED retry metadata must never launch. Record bounded, sanitized
    // reconciliation evidence and leave the step untouched so the stuck-run
    // reconciler / terminal Human Operator evaluation can re-evaluate the
    // now-unrecoverable state.
    if (hasMalformedWorkflowRetry(meta)) {
      results.push({
        runId: candidate.workflowRunId,
        action: "failed",
        reason: sanitizeErrorSummary("workflow retry metadata malformed; not launched") ?? "workflow retry metadata malformed",
      });
      continue;
    }
    const retryMeta = readWorkflowRetryMetadata(meta.workflowRetry);
    if (!retryMeta) continue;
    if (!isWorkflowRetryDue(meta.workflowRetry, now)) continue;
    const due = dueByRunId.get(candidate.workflowRunId) ?? [];
    due.push({
      stepRunId: candidate.stepRunId,
      workflowRunId: candidate.workflowRunId,
      companyId: candidate.companyId,
      issueId: candidate.issueId,
      retryNumber: retryMeta.retryNumber,
      sourceRequestId: retryMeta.sourceRequestId,
    });
    dueByRunId.set(candidate.workflowRunId, due);
  }

  for (const [runId, dueCandidates] of dueByRunId) {
    try {
      await syncWorkflowRunState(db, runId, "workflow_retry");
      const currentRows = await db.select({
        stepRunId: workflowStepRuns.id,
        workflowRunId: workflowStepRuns.workflowRunId,
        status: workflowStepRuns.status,
        retryCount: workflowStepRuns.retryCount,
        metadata: workflowStepRuns.metadata,
        lastDispatchRequestId: workflowStepRuns.lastDispatchRequestId,
        lastDispatchAcceptedAt: workflowStepRuns.lastDispatchAcceptedAt,
        startedAt: workflowStepRuns.startedAt,
        completedAt: workflowStepRuns.completedAt,
        issueId: workflowStepRuns.issueId,
        executionGeneration: workflowStepRuns.executionGeneration,
      })
        .from(workflowStepRuns)
        .where(inArray(workflowStepRuns.id, dueCandidates.map((candidate) => candidate.stepRunId)));
      const currentById = new Map(currentRows.map((row) => [row.stepRunId, row]));
      // [S1-35 rule 2] A due waiting retry that the sync could still not start because
      // its issue is cancelled can never start: wakeExistingWorkflowStepIssue refuses a
      // cancelled issue, and the preserved mark keeps the deadlock/stuck/terminal
      // checks away, so the run would stay running until a person ends it. END turns
      // the wait into one ordinary failed attempt; this covers the marks of decision
      // gate A, of a returned lost run, and of an issue cancelled after scheduling.
      let endedCancelledWaits = 0;
      for (const candidate of dueCandidates) {
        const current = currentById.get(candidate.stepRunId);
        if (!current || !current.issueId) continue;
        // [S1-35 rework] Rule 2's shape is decided WITHOUT the classifier: the classifier
        // answers "failed" for retryCount !== retryNumber before it ever looks at the
        // mark, and a checkpoint reopen with incrementRetry=false (checkpoint-stale-
        // consumer.ts) of a skipped step that has an issue writes the waiting mark with
        // retryNumber retryCount+1 while retryCount stays N — exactly the unstartable
        // wait rule 2 must end when the issue is cancelled. Shape: the current row
        // belongs to the same run, is pending, and holds a readable waiting mark with
        // the candidate's retry number. Everything else is unchanged: the issue read,
        // END's locked re-checks, and the classifier's role for the run-level results.
        if (current.workflowRunId !== candidate.workflowRunId) continue;
        if (current.status !== "pending") continue;
        const retryMeta = readWorkflowRetryMetadata(
          (current.metadata as Record<string, unknown> | null)?.workflowRetry,
        );
        if (!retryMeta || retryMeta.state !== "waiting"
          || retryMeta.retryNumber !== candidate.retryNumber) continue;
        // The issue status is read without a lock only to decide whether END may apply;
        // END re-checks everything under its own locks.
        const issueStatus = await readIssueStatusWithoutLock(db, candidate.companyId, current.issueId);
        if (issueStatus !== "cancelled") continue;
        if (await endWaitingRetryForCancelledIssue(db, {
          stepRunId: candidate.stepRunId,
          workflowRunId: candidate.workflowRunId,
          companyId: candidate.companyId,
          issueId: current.issueId,
          retryNumber: candidate.retryNumber,
          observedExecutionGeneration: current.executionGeneration,
          observedNextEligibleAt: retryMeta.nextEligibleAt,
        }, now)) endedCancelledWaits += 1;
      }
      if (endedCancelledWaits > 0) {
        // One ordinary sync after the end: its issue-state sync re-stamps
        // startedAt/completedAt from the issue, its retry pass refuses a cancelled
        // issue (rule 1 of workflow-step-retry-pass), and its finalizer — or the
        // deadlock/stuck checks — ends the run through the existing paths.
        await syncWorkflowRunState(db, runId, "workflow_retry");
        results.push({ runId, action: "recovered", reason: ENDED_CANCELLED_WAIT_REASON });
        continue;
      }
      const outcomes = dueCandidates.map((candidate) =>
        classifyDueWorkflowRetryRelease(candidate, currentById.get(candidate.stepRunId)));
      const action = outcomes.includes("recovered")
        ? "recovered"
        : outcomes.includes("failed")
          ? "failed"
          : "skipped";
      results.push(action === "recovered"
        ? { runId, action, reason: "due workflow retry released" }
        : action === "failed"
          ? { runId, action, reason: "due workflow retry did not gain authoritative execution evidence" }
          : { runId, action, reason: "due workflow retry remains waiting" });
    } catch (err) {
      results.push({ runId, action: "failed", reason: `retry release error: ${sanitizeErrorSummary(String(err)) ?? "error"}` });
    }
  }
  return results;
}

// Pure liveness check shared with the stuck-run reconciler and the terminal
// Human Operator classifier. Lives in retry-policy.js (DB-free) to avoid
// circular imports; re-exported here for existing callers.
export { isStepRunAwaitingRetry } from "./retry-policy.js";
