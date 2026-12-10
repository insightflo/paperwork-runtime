import { and, asc, inArray, notInArray, sql } from "drizzle-orm";
import {
  agentQueueAdmissionJobs,
  agentTaskSessions,
  costEvents,
  financeEvents,
  heartbeatRunEvents,
  heartbeatRunFinalizations,
  heartbeatRunFinalizationSteps,
  heartbeatRuns,
  qualityActions,
  type Db,
} from "@paperwork/db";
import { extractRows } from "./heartbeat-run-output-retention-shared.js";
import { TERMINAL_HEARTBEAT_RUN_STATUS_VALUES } from "./heartbeat-run-status.js";

export interface HeartbeatArchiveBundle {
  runs: Array<typeof heartbeatRuns.$inferSelect>;
  events: Array<typeof heartbeatRunEvents.$inferSelect>;
  finalizations: Array<typeof heartbeatRunFinalizations.$inferSelect>;
  finalizationSteps: Array<typeof heartbeatRunFinalizationSteps.$inferSelect>;
}

const ACTIVE_ADMISSION_JOB_STATES = ["pending", "leased"] as const;

export async function selectHeartbeatArchiveCandidates(
  db: Db,
  cutoff: Date,
  batchSize: number,
): Promise<string[]> {
  if (Number.isNaN(cutoff.getTime())) {
    throw new Error("Invalid archive cutoff date");
  }
  const limit = Math.trunc(batchSize);
  if (!Number.isFinite(limit) || limit <= 0) return [];

  const statuses = sql.join(
    TERMINAL_HEARTBEAT_RUN_STATUS_VALUES.map((status) => sql`${status}`),
    sql`, `,
  );
  const cutoffIso = cutoff.toISOString();
  const result = await db.execute(sql`
    SELECT hr.id AS id
    FROM heartbeat_runs hr
    WHERE hr.status IN (${statuses})
      AND hr.created_at < ${cutoffIso}::timestamptz
      AND NOT (hr.finalization_version > 0 AND hr.settled_at IS NULL)
      AND NOT EXISTS (
        SELECT 1
        FROM quality_occurrences qo
        WHERE qo.company_id = hr.company_id
          AND qo.producer_run_id = hr.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM agent_queue_admission_jobs qj
        WHERE qj.heartbeat_run_id = hr.id
          AND qj.state IN ('pending', 'leased')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM agent_task_sessions ats
        WHERE ats.last_run_id = hr.id
          AND ats.updated_at >= ${cutoffIso}::timestamptz
      )
    ORDER BY hr.created_at ASC, hr.id ASC
    LIMIT ${limit}
  `);

  return extractRows(result).map((row) => String(row.id));
}

export async function loadHeartbeatArchiveBundle(
  db: Db,
  runIds: readonly string[],
): Promise<HeartbeatArchiveBundle> {
  if (runIds.length === 0) {
    return { runs: [], events: [], finalizations: [], finalizationSteps: [] };
  }
  const ids = [...runIds];
  const [runs, events, finalizations, finalizationSteps] = await Promise.all([
    db
      .select()
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, ids))
      .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id)),
    db
      .select()
      .from(heartbeatRunEvents)
      .where(inArray(heartbeatRunEvents.runId, ids))
      .orderBy(asc(heartbeatRunEvents.runId), asc(heartbeatRunEvents.id)),
    db
      .select()
      .from(heartbeatRunFinalizations)
      .where(inArray(heartbeatRunFinalizations.heartbeatRunId, ids))
      .orderBy(asc(heartbeatRunFinalizations.heartbeatRunId)),
    db
      .select()
      .from(heartbeatRunFinalizationSteps)
      .where(inArray(heartbeatRunFinalizationSteps.heartbeatRunId, ids))
      .orderBy(
        asc(heartbeatRunFinalizationSteps.heartbeatRunId),
        asc(heartbeatRunFinalizationSteps.id),
      ),
  ]);
  return { runs, events, finalizations, finalizationSteps };
}

/**
 * Deletes archived runs inside one transaction using the pinned 8-step
 * NO ACTION FK-safe order so ledger and audit rows remain intact with nulled
 * run links and PG 23503 foreign-key violations cannot occur.
 */
export async function deleteArchivedHeartbeatRuns(
  db: Db,
  runIds: readonly string[],
): Promise<number> {
  if (runIds.length === 0) return 0;
  const ids = [...runIds];

  return db.transaction(async (tx) => {
    await tx
      .update(costEvents)
      .set({ heartbeatRunId: null })
      .where(inArray(costEvents.heartbeatRunId, ids));

    await tx
      .update(financeEvents)
      .set({ heartbeatRunId: null })
      .where(inArray(financeEvents.heartbeatRunId, ids));

    await tx
      .update(agentTaskSessions)
      .set({ lastRunId: null })
      .where(inArray(agentTaskSessions.lastRunId, ids));

    await tx
      .update(qualityActions)
      .set({ firstAcceptedRunId: null })
      .where(inArray(qualityActions.firstAcceptedRunId, ids));

    await tx
      .update(agentQueueAdmissionJobs)
      .set({ heartbeatRunId: null })
      .where(
        and(
          inArray(agentQueueAdmissionJobs.heartbeatRunId, ids),
          notInArray(agentQueueAdmissionJobs.state, [...ACTIVE_ADMISSION_JOB_STATES]),
        ),
      );

    await tx
      .delete(heartbeatRunFinalizationSteps)
      .where(inArray(heartbeatRunFinalizationSteps.heartbeatRunId, ids));

    await tx
      .delete(heartbeatRunFinalizations)
      .where(inArray(heartbeatRunFinalizations.heartbeatRunId, ids));

    const deleted = await tx
      .delete(heartbeatRuns)
      .where(inArray(heartbeatRuns.id, ids))
      .returning({ id: heartbeatRuns.id });

    return deleted.length;
  });
}
