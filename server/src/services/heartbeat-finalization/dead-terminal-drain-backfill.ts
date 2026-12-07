import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { heartbeatRuns, workflowTransitionEvents } from "@paperwork/db";
import { observeQuiescenceResources } from "./quiescence-probe.js";
import { logger } from "../../middleware/logger.js";

const TERMINAL_STATUSES = ["succeeded", "failed", "cancelled", "timed_out"];
type Run = typeof heartbeatRuns.$inferSelect;

export type DeadRunActualDrainBackfillResult =
  | { outcome: "written" | "existing"; evidenceEventId: string; run: Run }
  | { outcome: "held"; reason: string };

/**
 * Fail-closed OS process death proof. Only a positive integer pid whose probe
 * throws ESRCH is dead; null, live processes, EPERM, and every other error are not evidence.
 */
export function isProvablyDeadPid(pid: number | null | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function held(reason: string): DeadRunActualDrainBackfillResult {
  return { outcome: "held", reason };
}

/**
 * Best-effort canonical actual-drain backfill for a workflow run that is already
 * terminally settled but whose process is provably dead. The run is always re-read
 * after settlement so no stale pre-settlement snapshot can authorize evidence.
 */
export async function backfillSettledDeadRunActualDrain(
  db: Db,
  runId: string,
  now: Date,
  cutoff: Date,
): Promise<DeadRunActualDrainBackfillResult> {
  void now;
  const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  if (!run || !TERMINAL_STATUSES.includes(run.status)) return held("run_not_terminal");
  if (run.finalizationVersion !== 1 || run.settledAt === null) return held("run_not_settled");
  if (!run.workflowStepRunId) return held("workflow_step_missing");
  if ((run.finishedAt ?? run.updatedAt).getTime() >= cutoff.getTime()) return held("within_grace");
  if (!isProvablyDeadPid(run.processPid)) return held("process_death_unproven");

  const resources = await observeQuiescenceResources(db, run);
  if (!Object.values(resources).every(Boolean)) return held("resources_not_quiescent");
  const drain = await import("../heartbeat-actual-drain.js");
  const identity = await drain.freezeHeartbeatActualDrainIdentity(db, run, run.contextSnapshot);
  if (!identity) return held("actual_identity_unproven");
  const existing = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
    .where(and(
      eq(workflowTransitionEvents.heartbeatRunId, run.id),
      eq(workflowTransitionEvents.eventType, drain.HEARTBEAT_ACTUAL_DRAIN_EVENT_TYPE),
    )).limit(1);
  if (existing.length > 0) return held("actual_drain_already_exists");

  const observedAt = run.finishedAt ?? run.settledAt;
  const actual = run.status === "succeeded"
    ? { outcome: "fulfilled" as const, value: undefined, observedAt }
    : { outcome: "rejected" as const, error: run.error ?? `terminal_run_${run.status}`, observedAt };
  const written = await drain.writeHeartbeatActualDrain(db, identity, actual, {
    releaseCalled: true,
    releaseSucceeded: true,
    settlementCalled: true,
    settlementSucceeded: true,
    resources,
  });
  if (written.outcome === "held") return held(written.reason);
  return { outcome: written.outcome, evidenceEventId: written.evidenceEventId, run };
}

/**
 * Bounded recovery sweep for already-settled dead workflow runs that have a pending
 * QA remediation preparation but no durable actual-drain receipt.
 */
export async function sweepSettledDeadWorkflowRunsMissingActualDrain(
  db: Db,
  now: Date,
  cutoff: Date,
): Promise<number> {
  const cutoffIso = cutoff.toISOString();
  const candidates = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .where(and(
      inArray(heartbeatRuns.status, TERMINAL_STATUSES),
      eq(heartbeatRuns.finalizationVersion, 1),
      isNotNull(heartbeatRuns.settledAt),
      isNotNull(heartbeatRuns.processPid),
      isNotNull(heartbeatRuns.workflowStepRunId),
      sql`COALESCE(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt}) < ${cutoffIso}`,
      sql`exists (select 1 from workflow_transition_events wte
        where wte.workflow_step_run_id = ${heartbeatRuns.workflowStepRunId}
        and wte.event_type = 'qa_remediation_prepared')`,
      sql`not exists (select 1 from workflow_transition_events wte
        where wte.heartbeat_run_id = ${heartbeatRuns.id}
        and wte.event_type = 'heartbeat_actual_drained_v1')`,
    )).limit(20);

  let writtenCount = 0;
  for (const candidate of candidates) {
    try {
      const result = await backfillSettledDeadRunActualDrain(db, candidate.id, now, cutoff);
      if (result.outcome !== "written") continue;
      writtenCount += 1;
      const { syncWorkflowAfterHeartbeatSettlement } = await import("./post-execution.js");
      await syncWorkflowAfterHeartbeatSettlement(db, result.run);
    } catch (err) {
      logger.warn({ err, runId: candidate.id }, "dead terminal actual-drain sweep candidate failed");
    }
  }
  return writtenCount;
}
