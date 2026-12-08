import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issues,
  missions,
  type Db,
} from "@paperwork/db";
import { lifecycleInFlightClause } from "../heartbeat-finalization/lifecycle-active.js";
import { uuidAwareTextEqualitySql } from "./mission-identity.js";

const ACTIVE_OWNER_WAKEUP_STATUSES = ["queued", "claimed", "deferred_issue_execution"] as const;

// Matches the scheduler's active-execution timeout so a zombie owner run cannot
// suppress escalation forever; live runs refresh updated_at while executing.
const OWNER_EXECUTION_STALE_AFTER_MS = 15 * 60 * 1000;

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function ownerMissionIssueExistsSql(table: "heartbeat_runs" | "agent_wakeup_requests", companyId: string, missionId: string) {
  return sql`exists (
    select 1 from issues owner_scope_issue
    where owner_scope_issue.id = ${sql.raw(table)}.issue_id
      and owner_scope_issue.company_id = ${companyId}
      and owner_scope_issue.mission_id = ${missionId}
      and owner_scope_issue.origin_kind in ('mission_main_executor_oversight', 'mission_main_executor_unblock')
  )`;
}

/**
 * Structured liveness probe for the mission owner agent only. Non-owner worker
 * activity must never suppress owner escalation, while stale/zombie owner rows
 * must remain recoverable by the existing reaper and supervision paths.
 */
export async function hasActiveMissionOwnerExecution(db: Db, input: {
  companyId: string;
  missionId: string;
  ownerAgentId?: string | null;
  anchorIssueIds?: readonly string[];
  now?: Date;
}): Promise<{ active: true; runId: string } | { active: true; wakeupId: string } | { active: false }> {
  let ownerAgentId = input.ownerAgentId ?? null;
  if (!ownerAgentId) {
    const [mission] = await db
      .select({ ownerAgentId: missions.ownerAgentId })
      .from(missions)
      .where(and(eq(missions.companyId, input.companyId), eq(missions.id, input.missionId)))
      .limit(1);
    ownerAgentId = mission?.ownerAgentId ?? null;
  }
  if (!ownerAgentId) return { active: false };

  const anchorIssueIds = uniqueStrings(input.anchorIssueIds ?? []);
  const staleCutoff = new Date((input.now ?? new Date()).getTime() - OWNER_EXECUTION_STALE_AFTER_MS);
  const missionScopedAnchorIssueIds = anchorIssueIds.length > 0
    ? (await db
      .select({ id: issues.id })
      .from(issues)
      .where(and(
        eq(issues.companyId, input.companyId),
        eq(issues.missionId, input.missionId),
        inArray(issues.id, anchorIssueIds),
      ))).map((row) => row.id)
    : [];
  const inFlightClause = await lifecycleInFlightClause(db);
  const runScope = or(
    uuidAwareTextEqualitySql(sql`heartbeat_runs.context_snapshot ->> 'missionId'`, input.missionId),
    ownerMissionIssueExistsSql("heartbeat_runs", input.companyId, input.missionId),
    ...(missionScopedAnchorIssueIds.length > 0 ? [inArray(heartbeatRuns.issueId, missionScopedAnchorIssueIds)] : []),
  );
  const [run] = await db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, ownerAgentId),
      // lifecycleInFlightClause can include terminal-unsettled v1 rows; this probe requires live execution.
      inArray(heartbeatRuns.status, ["queued", "running"]),
      inFlightClause,
      gte(heartbeatRuns.updatedAt, staleCutoff),
      runScope,
    ))
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(1);
  if (run) return { active: true, runId: run.id };

  const wakeupScope = or(
    eq(agentWakeupRequests.missionId, input.missionId),
    uuidAwareTextEqualitySql(sql`${agentWakeupRequests.payload} ->> 'missionId'`, input.missionId),
    ownerMissionIssueExistsSql("agent_wakeup_requests", input.companyId, input.missionId),
    ...(missionScopedAnchorIssueIds.length > 0 ? [inArray(agentWakeupRequests.issueId, missionScopedAnchorIssueIds)] : []),
  );
  const [wakeup] = await db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.agentId, ownerAgentId),
      inArray(agentWakeupRequests.status, [...ACTIVE_OWNER_WAKEUP_STATUSES]),
      isNull(agentWakeupRequests.finishedAt),
      gte(agentWakeupRequests.updatedAt, staleCutoff),
      wakeupScope,
    ))
    .orderBy(desc(agentWakeupRequests.requestedAt))
    .limit(1);
  return wakeup ? { active: true, wakeupId: wakeup.id } : { active: false };
}
