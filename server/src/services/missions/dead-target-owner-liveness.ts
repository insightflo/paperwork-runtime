import { and, desc, eq, gte, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisions,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { isUuidLike } from "@paperwork/shared";
import { lifecycleInFlightClause } from "../heartbeat-finalization/lifecycle-active.js";
import { uuidAwareTextEqualitySql } from "./mission-identity.js";

const ACTIVE_OWNER_WAKEUP_STATUSES = ["queued", "claimed", "deferred_issue_execution"] as const;
const MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE = "mission_owner_human_input";
const GENERIC_FALLBACK_SYMPTOM = "미션 진행이 멈춰 오너가 사람의 방향 결정을 요청했습니다.";

export const MECHANICAL_SYSTEM_BACKSTOP_EVENT_TYPES: ReadonlySet<string> = new Set([
  "mission_owner_dead_target_escalation",
  "mission_owner_unblock_cap_escalation",
  "terminal_mission_human_operator_report",
] as const);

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

export async function isMechanicalSystemBackstopCard(db: Pick<Db, "select">, companyId: string, card: {
  requestKey: string;
  sourceType?: string | null;
  sourceId?: string | null;
}): Promise<boolean> {
  if ((card.sourceType != null && card.sourceType !== MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE) || !card.requestKey.startsWith("moi1:")) {
    return false;
  }
  const sourceId = card.sourceId ?? "";
  if (!isUuidLike(sourceId)) return false;
  const [row] = await db
    .select({ eventType: workflowTransitionEvents.eventType, heartbeatRunId: workflowTransitionEvents.heartbeatRunId })
    .from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.id, sourceId)))
    .limit(1);
  return Boolean(row && MECHANICAL_SYSTEM_BACKSTOP_EVENT_TYPES.has(row.eventType) && row.heartbeatRunId === null);
}

export type SystemBackstopGateDecision =
  | { allow: true }
  | { allow: false; reason: "owner_run_active"; runId: string }
  | { allow: false; reason: "owner_wakeup_active"; wakeupId: string }
  | { allow: false; reason: "owner_card_pending"; operatorDecisionId: string };

function isBlankGenericFallbackMissionHumanCard(card: { requestKey: string; definition?: unknown }): boolean {
  if (!card.requestKey.startsWith("moi1:")) return false;
  const definition = card.definition as { humanReview?: { symptom?: unknown } } | null | undefined;
  const symptom = typeof definition?.humanReview?.symptom === "string" ? definition.humanReview.symptom.trim() : "";
  return !symptom || symptom.startsWith(GENERIC_FALLBACK_SYMPTOM);
}

export async function canEmitSystemBackstopCard(db: Db, input: {
  companyId: string;
  missionId: string;
  ownerAgentId?: string | null;
  anchorIssueIds?: readonly string[];
  now?: Date;
}): Promise<SystemBackstopGateDecision> {
  const execution = await hasActiveMissionOwnerExecution(db, input);
  if (execution.active) {
    return "runId" in execution
      ? { allow: false, reason: "owner_run_active", runId: execution.runId }
      : { allow: false, reason: "owner_wakeup_active", wakeupId: execution.wakeupId };
  }
  const pendingCards = await db
    .select({
      id: operatorDecisions.id,
      requestKey: operatorDecisions.requestKey,
      sourceType: operatorDecisions.sourceType,
      sourceId: operatorDecisions.sourceId,
      definition: operatorDecisions.definition,
    })
    .from(operatorDecisions)
    .where(and(
      eq(operatorDecisions.companyId, input.companyId),
      eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
      eq(operatorDecisions.status, "pending"),
      sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`,
    ))
    .orderBy(desc(operatorDecisions.createdAt));
  for (const card of pendingCards) {
    if (!(await isMechanicalSystemBackstopCard(db, input.companyId, card)) && !isBlankGenericFallbackMissionHumanCard(card)) {
      return { allow: false, reason: "owner_card_pending", operatorDecisionId: card.id };
    }
  }
  return { allow: true };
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
  const controlAssignees = await db
    .select({ assigneeAgentId: issues.assigneeAgentId })
    .from(issues)
    .where(and(
      eq(issues.companyId, input.companyId),
      eq(issues.missionId, input.missionId),
      inArray(issues.originKind, ["mission_main_executor_oversight", "mission_main_executor_unblock"]),
      isNull(issues.hiddenAt),
      notInArray(issues.status, ["done", "cancelled"]),
    ));
  const agentIds = uniqueStrings([ownerAgentId, ...controlAssignees.map((row) => row.assigneeAgentId)]);
  if (agentIds.length === 0) return { active: false };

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
      inArray(heartbeatRuns.agentId, agentIds),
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
      inArray(agentWakeupRequests.agentId, agentIds),
      inArray(agentWakeupRequests.status, [...ACTIVE_OWNER_WAKEUP_STATUSES]),
      isNull(agentWakeupRequests.finishedAt),
      gte(agentWakeupRequests.updatedAt, staleCutoff),
      wakeupScope,
    ))
    .orderBy(desc(agentWakeupRequests.requestedAt))
    .limit(1);
  return wakeup ? { active: true, wakeupId: wakeup.id } : { active: false };
}
