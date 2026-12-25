// server/src/services/workflow/retry-reconciler.ts
//
// Reconciles delayed workflow step retries. Finds pending step runs with
// workflowRetry metadata whose nextEligibleAt has elapsed and dispatches
// them through normal syncWorkflowRunState.

import type { Db } from "@paperwork/db";
import { eq, and, desc, inArray, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issues, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import { isWorkflowRetryDue, readWorkflowRetryMetadata, hasMalformedWorkflowRetry, sanitizeErrorSummary } from "./retry-policy.js";
import { COALESCED_NULL_RUN_MAX_AGE_MS, isOrphanedDispatchingRetry, revertDispatchingRetryToWaiting } from "./retry-metadata.js";
import { lifecycleInFlightClause } from "../heartbeat-finalization/lifecycle-active.js";
import { syncWorkflowRunState } from "./dag-engine.js";
import { reconcileReplacementStarts } from "./replacement-start-reconciler.js";
import { reconcileAcceptedToolRecoveries } from "./tool-recovery-delivery.js";
import type { ReconciliationResult } from "./reconciler.js";

type DueRetryCandidate = { stepRunId: string; workflowRunId: string; retryNumber: number; sourceRequestId: string | null };
type DueRetryCurrentRow = {
  stepRunId: string; workflowRunId: string; status: string; retryCount: number; metadata: unknown;
  lastDispatchRequestId: string | null; lastDispatchAcceptedAt: Date | null; startedAt: Date | null; completedAt: Date | null;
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
 *  re-woken directly by the next due-retry pass: workflow-step-wake admits todo, and
 *  the promoted execution leaves in_progress. These states skip the settlement sync
 *  below entirely — the retry simply goes back to waiting and is re-dispatched.
 *  [S1-18 rework] Every other issue state (done, blocked, cancelled, in_review) is first
 *  settled through syncWorkflowRunState in settleOrphanedRunningStepThroughRunSync, so
 *  the sync's own issue-state rules complete or fail the step (and run the counted
 *  retry/exhaustion path) where they can. [fk_e729c12a28a4] A running step that is
 *  still running after that sync is now reverted to waiting as well: a step that has
 *  an issue must never lose its retry mark, whatever the issue state is. Only a
 *  running step without an issue keeps the legacy `cleared` outcome, because no issue
 *  state can ever settle it. */
const RUNNING_STEP_RETRY_RECOVERY_ISSUE_STATUSES = ["todo", "in_progress"] as const;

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
 * [S1-18 rework] A running step whose lost dispatching retry can no longer be woken by its
 * issue (done, blocked, cancelled, in_review) is settled through the normal sync FIRST,
 * outside the row transaction — the sync's issue-state rules complete the step for a done
 * issue, fail it for blocked/cancelled/in_review, and run the counted retry or the
 * exhaustion path. A sync that resolves without moving the step (a QA issue done without
 * an official verdict, a required work product that was never registered) is also fine:
 * revertOneOrphanedDispatchingRetry then reverts that still-running step to waiting under
 * lock, so the retry mark survives. A pending step, a step without an issue, a live
 * heartbeat/wake, and todo/in_progress issues never reach the sync.
 *
 * A thrown sync propagates to the caller's per-row catch, which reports the run `failed`
 * and leaves the retry record untouched, so the next pass tries again.
 */
async function settleOrphanedRunningStepThroughRunSync(
  db: Db,
  row: OrphanDispatchingRow,
  now: Date,
): Promise<void> {
  if (row.status !== "running" || !row.issueId) return;
  if (await hasLiveRetryExecutionSignal(db, {
    companyId: row.companyId, stepRunId: row.stepRunId, issueId: row.issueId, now,
  })) return;
  const issueStatus = await readIssueStatusWithoutLock(db, row.companyId, row.issueId);
  if (issueStatus === null || (RUNNING_STEP_RETRY_RECOVERY_ISSUE_STATUSES as readonly string[]).includes(issueStatus)) {
    return;
  }
  await syncWorkflowRunState(db, row.workflowRunId, "workflow_retry");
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
    // [S1-17 / fk_e729c12a28a4] A running step that has an issue goes back to pending +
    // waiting like a pending step, whatever the issue state is: the issue can be settled
    // or re-woken by a later pass, so the lost retry is re-dispatched instead of the step
    // staying running for ever without a run. Only a running step whose issue row is
    // gone (issueStatus null, including no issue at all) keeps the legacy `cleared`
    // outcome — no issue state can ever settle it.
    const issueStatus = isRunning && stepRun.issueId
      ? await readIssueStatusWithoutLock(tx, candidate.companyId, stepRun.issueId)
      : null;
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
        ? { retryNumber: retryMeta.retryNumber, maxRetries: retryMeta.maxRetries, revertedAt: now.toISOString() }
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
      inArray(workflowStepRuns.status, ["pending", "running"]),
      eq(workflowRuns.status, "running"),
      sql`${workflowStepRuns.metadata}->'workflowRetry'->>'state' = 'dispatching'`,
    ));
  const results: ReconciliationResult[] = [];
  for (const row of rows) {
    if (!isOrphanedDispatchingRetry(await orphanAgeInput(db, row, row.companyId, row.stepRunId), now)) continue;
    try {
      // [S1-18 rework] Settle a lost running step through the run sync before the retry
      // record is ever touched; a thrown sync is reported by the catch below and the
      // record survives for the next pass.
      await settleOrphanedRunningStepThroughRunSync(db, row, now);
      const outcome = await revertOneOrphanedDispatchingRetry(db, row, now);
      if (outcome) {
        results.push({
          runId: row.workflowRunId, action: "recovered",
          reason: outcome === "cleared"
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
      })
        .from(workflowStepRuns)
        .where(inArray(workflowStepRuns.id, dueCandidates.map((candidate) => candidate.stepRunId)));
      const currentById = new Map(currentRows.map((row) => [row.stepRunId, row]));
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
