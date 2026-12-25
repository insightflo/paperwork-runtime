// [purpose] S1-38 ended-run recheck. A workflow_resume wake of generation G+1 that is
//   merged into the still-ending heartbeat run of generation G (issue_execution_same_name)
//   is lost: that run never reads it and only the five-minute periodic reconciler
//   recovered it (7 of 7 in 14 days). This module gives the end of executeRun one more
//   caller of that same reconciler: right after the ended run's release and settlement it
//   rechecks the step the run executed, and only when the step was reset to a NEWER
//   generation while the run was ending.
// [contents]
//   1. syncWorkflowRunStateAfterActualDrain — moved unchanged in behaviour from
//      heartbeat.ts's actual-drain tail (heartbeat.ts rule 8: the file may not grow).
//   2. recheckEndedWorkflowStepRun — the recheck. It reads the ended run and its step
//      fresh from the database by the typed columns and calls the reconciler with the
//      scope of that one step only if ALL hold: the run has a workflow step and a
//      generation, the run is terminal and settled as lifecycleInFlightClause sees it,
//      the step is pending, and step.executionGeneration > run.workflowExecutionGeneration.
//      The last condition binds: the woken run carries the current generation, so its own
//      end can never cause another recheck, and a run that ends at once cannot loop.
//      An error is logged once with warn and never thrown — release, settlement and the
//      drain receipt must never be delayed or failed by this recheck. The five-minute
//      tick stays the safety net, also for a process that dies.
// [수정시 주의] dag-engine 과 the reconciler are imported dynamically (like the moved
//   block did): a static import would close a cycle heartbeat -> this file ->
//   runnable-step-wakeups-reconciler -> dag-engine -> heartbeat.
import { and, eq, inArray, isNotNull, not } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { heartbeatRuns, workflowStepRuns } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { lifecycleInFlightClause } from "./heartbeat-finalization/lifecycle-active.js";

const TERMINAL_HEARTBEAT_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out"] as const;

/**
 * The actual-drain workflow re-evaluation, moved unchanged in behaviour out of
 * heartbeat.ts's executeRun tail (the file may not grow past its current line count).
 * Failures are warned once and swallowed exactly as before: durable evidence remains.
 */
export async function syncWorkflowRunStateAfterActualDrain(
  db: Db,
  workflowRunId: string,
  heartbeatRunId: string,
): Promise<void> {
  try {
    const { syncWorkflowRunState } = await import("./workflow/dag-engine.js");
    await syncWorkflowRunState(db, workflowRunId, "heartbeat_promotion", { requireRunning: true });
  } catch (syncErr) {
    logger.warn({ err: syncErr, runId: heartbeatRunId, workflowRunId },
      "heartbeat actual-drain workflow re-evaluation failed; durable evidence remains available");
  }
}

/**
 * [S1-38] Recheck the workflow step of a just-ended heartbeat run and wake its rework
 * through the ordinary runnable-step reconciler. Never throws; one warn on error.
 */
export async function recheckEndedWorkflowStepRun(db: Db, heartbeatRunId: string): Promise<void> {
  try {
    const inFlight = await lifecycleInFlightClause(db);
    const [run] = await db
      .select({
        workflowStepRunId: heartbeatRuns.workflowStepRunId,
        workflowExecutionGeneration: heartbeatRuns.workflowExecutionGeneration,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.id, heartbeatRunId),
        isNotNull(heartbeatRuns.workflowStepRunId),
        isNotNull(heartbeatRuns.workflowExecutionGeneration),
        inArray(heartbeatRuns.status, [...TERMINAL_HEARTBEAT_RUN_STATUSES]),
        not(inFlight),
      ))
      .limit(1);
    if (!run || run.workflowStepRunId === null || run.workflowExecutionGeneration === null) return;
    const [step] = await db
      .select({
        id: workflowStepRuns.id,
        workflowRunId: workflowStepRuns.workflowRunId,
        status: workflowStepRuns.status,
        executionGeneration: workflowStepRuns.executionGeneration,
      })
      .from(workflowStepRuns)
      .where(eq(workflowStepRuns.id, run.workflowStepRunId))
      .limit(1);
    if (!step || step.status !== "pending") return;
    if (!(step.executionGeneration > run.workflowExecutionGeneration)) return;
    const { reconcileRunnableWorkflowStepWakeups } = await import("./workflow/runnable-step-wakeups-reconciler.js");
    await reconcileRunnableWorkflowStepWakeups(db, 5, { workflowRunId: step.workflowRunId, stepRunId: step.id });
  } catch (error) {
    logger.warn({ err: error, runId: heartbeatRunId }, "heartbeat ended-run workflow step recheck failed");
  }
}
