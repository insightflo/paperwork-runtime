// server/src/services/workflow/retry-reconciler.ts
//
// Reconciles delayed workflow step retries. Finds pending step runs with
// workflowRetry metadata whose nextEligibleAt has elapsed and dispatches
// them through normal syncWorkflowRunState.

import type { Db } from "@paperwork/db";
import { eq, and, desc, inArray, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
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
  stepRunId: string; workflowRunId: string; companyId: string; issueId: string | null;
  retryCount: number; executionGeneration: number; metadata: unknown; lastDispatchAcceptedAt: Date | null;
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
    const nextMetadata = isRunning
      ? clearOrphanedDispatchingRetryMetadata(stepRun.metadata)
      : revertDispatchingRetryToWaiting(stepRun.metadata, now);
    if (!nextMetadata) return null;
    const updated = await tx.update(workflowStepRuns).set({ metadata: nextMetadata }).where(and(
      eq(workflowStepRuns.id, stepRun.id),
      eq(workflowStepRuns.status, stepRun.status),
      eq(workflowStepRuns.retryCount, stepRun.retryCount),
      eq(workflowStepRuns.executionGeneration, stepRun.executionGeneration),
      sql`${workflowStepRuns.metadata} = ${JSON.stringify(stepRun.metadata)}::jsonb`,
    )).returning({ id: workflowStepRuns.id });
    if (updated.length === 0) return null;
    const eventType = isRunning ? "workflow_retry_dispatching_orphan_cleared" : "workflow_retry_dispatching_orphan_reverted";
    await tx.insert(workflowTransitionEvents).values({
      companyId: candidate.companyId, workflowRunId: stepRun.workflowRunId, workflowStepRunId: stepRun.id,
      issueId: stepRun.issueId, executionGeneration: stepRun.executionGeneration,
      eventType, layer: "workflow_retry",
      fromStatus: stepRun.status, toStatus: stepRun.status, decision: isRunning ? "clear" : "retry",
      reason: isRunning ? "orphaned_dispatching_retry_cleared" : "orphaned_dispatching_retry_reverted",
      reasonCode: eventType,
      idempotencyKey: isRunning
        ? `workflow-retry-dispatching-orphan-cleared:${stepRun.id}:${retryMeta.retryNumber}:${stepRun.executionGeneration}`
        : `workflow-retry-dispatching-orphan:${stepRun.id}:${retryMeta.retryNumber}:${stepRun.executionGeneration}`,
      payload: isRunning
        ? { retryNumber: retryMeta.retryNumber, maxRetries: retryMeta.maxRetries, clearedAt: now.toISOString() }
        : { retryNumber: retryMeta.retryNumber, maxRetries: retryMeta.maxRetries, revertedAt: now.toISOString() },
    }).onConflictDoNothing();
    return isRunning ? "cleared" : "reverted";
  });
}

async function revertOrphanedDispatchingRetries(db: Db, now: Date): Promise<ReconciliationResult[]> {
  const rows = await db.select({
    stepRunId: workflowStepRuns.id, workflowRunId: workflowStepRuns.workflowRunId, companyId: workflowRuns.companyId,
    issueId: workflowStepRuns.issueId, retryCount: workflowStepRuns.retryCount,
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
