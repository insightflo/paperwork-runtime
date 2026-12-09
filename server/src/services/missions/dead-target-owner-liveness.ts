import { and, asc, desc, eq, gt, gte, inArray, is, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import {
  agentWakeupRequests, heartbeatRuns, issues, missions, operatorDecisions, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { isUuidLike } from "@paperwork/shared";
import { logger } from "../../middleware/logger.js";
import { lifecycleInFlightClause } from "../heartbeat-finalization/lifecycle-active.js";
import { uuidAwareTextEqualitySql } from "./mission-identity.js";

const ACTIVE_OWNER_WAKEUP_STATUSES = ["queued", "claimed", "deferred_issue_execution"] as const;
const MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE = "mission_owner_human_input";
const GENERIC_FALLBACK_SYMPTOM = "미션 진행이 멈춰 오너가 사람의 방향 결정을 요청했습니다.";
export const POST_CANCEL_OWNER_WAKE_EVENT = "post_cancel_owner_wake_requested";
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
export function postCancelOwnerWakeKey(decisionId: string) {
  return `post-cancel-owner-wake:${decisionId}`;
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
  | { allow: false; reason: "owner_card_pending"; operatorDecisionId: string }
  | { allow: false; reason: "owner_turn_pending_after_cancel"; cancelledDecisionId: string; cancelledAt: Date };
export type MissionOwnerScopeInput = {
  companyId: string;
  missionId: string;
  ownerAgentId?: string | null;
  anchorIssueIds?: readonly string[];
  now?: Date;
};

function isBlankGenericFallbackMissionHumanCard(card: { requestKey: string; definition?: unknown }): boolean {
  if (!card.requestKey.startsWith("moi1:")) return false;
  const definition = card.definition as { humanReview?: { symptom?: unknown } } | null | undefined;
  const symptom = typeof definition?.humanReview?.symptom === "string" ? definition.humanReview.symptom.trim() : "";
  return !symptom || symptom.startsWith(GENERIC_FALLBACK_SYMPTOM);
}

async function resolveMissionOwnerScope(db: Db, input: MissionOwnerScopeInput) {
  let ownerAgentId = input.ownerAgentId ?? null;
  if (!ownerAgentId) {
    const [mission] = await db.select({ ownerAgentId: missions.ownerAgentId }).from(missions)
      .where(and(eq(missions.companyId, input.companyId), eq(missions.id, input.missionId))).limit(1);
    ownerAgentId = mission?.ownerAgentId ?? null;
  }
  const controlAssignees = await db.select({ assigneeAgentId: issues.assigneeAgentId }).from(issues).where(and(
    eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId),
    inArray(issues.originKind, ["mission_main_executor_oversight", "mission_main_executor_unblock"]),
    isNull(issues.hiddenAt), notInArray(issues.status, ["done", "cancelled"]),
  ));
  const agentIds = uniqueStrings([ownerAgentId, ...controlAssignees.map((row) => row.assigneeAgentId)]);
  const anchorIssueIds = uniqueStrings(input.anchorIssueIds ?? []);
  const missionScopedAnchorIssueIds = anchorIssueIds.length > 0
    ? (await db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId), inArray(issues.id, anchorIssueIds),
    ))).map((row) => row.id)
    : [];
  const runScope = or(
    uuidAwareTextEqualitySql(sql`heartbeat_runs.context_snapshot ->> 'missionId'`, input.missionId),
    ownerMissionIssueExistsSql("heartbeat_runs", input.companyId, input.missionId),
    ...(missionScopedAnchorIssueIds.length > 0 ? [inArray(heartbeatRuns.issueId, missionScopedAnchorIssueIds)] : []),
  );
  return { ownerAgentId, agentIds, runScope };
}

export async function wakeMissionOwnerForPostCancelTurn(db: Db, input: {
  companyId: string;
  missionId: string;
  ownerAgentId: string;
  issueId?: string | null;
  cancelledDecisionId: string;
  onWake?: () => unknown | Promise<unknown>;
}): Promise<boolean> {
  if (is(db, PgTransaction)) return false;
  let wakeIssueId = input.issueId ?? null;
  if (!wakeIssueId) {
    const [oversight] = await db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId),
      eq(issues.originKind, "mission_main_executor_oversight"), isNull(issues.hiddenAt),
      notInArray(issues.status, ["done", "cancelled"]),
    )).orderBy(asc(issues.createdAt), asc(issues.id)).limit(1);
    wakeIssueId = oversight?.id ?? null;
  }
  const issueScope = wakeIssueId ? { issueId: wakeIssueId } : {};
  const key = postCancelOwnerWakeKey(input.cancelledDecisionId);
  const [claim] = await db.insert(workflowTransitionEvents).values({
    companyId: input.companyId, missionId: input.missionId, ...issueScope,
    eventType: POST_CANCEL_OWNER_WAKE_EVENT, layer: "mission_owner_recovery", idempotencyKey: key,
    decision: "wake", reasonCode: POST_CANCEL_OWNER_WAKE_EVENT,
    payload: { kind: POST_CANCEL_OWNER_WAKE_EVENT, cancelledDecisionId: input.cancelledDecisionId, ...issueScope },
  }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });
  if (!claim) return false;
  try {
    if (input.onWake) await input.onWake();
    else {
      const { heartbeatService } = await import("../heartbeat.js");
      await heartbeatService(db).wakeup(input.ownerAgentId, {
        source: "automation", triggerDetail: "system", reason: "post_cancel_owner_turn_before_backstop",
        idempotencyKey: key,
        payload: { missionId: input.missionId, ...issueScope, cancelledDecisionId: input.cancelledDecisionId },
        requestedByActorType: "system", requestedByActorId: "system-backstop-gate",
        contextSnapshot: {
          missionId: input.missionId, ...issueScope, source: "post_cancel_owner_turn_before_backstop",
          cancelledDecisionId: input.cancelledDecisionId,
        },
      });
    }
    return true;
  } catch (error) {
    logger.warn({ err: error, missionId: input.missionId, cancelledDecisionId: input.cancelledDecisionId },
      "post-cancel owner wakeup failed; releasing claim for retry");
    try {
      await db.delete(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.id, claim.id),
      ));
    } catch (cleanupError) {
      logger.warn({ err: cleanupError, missionId: input.missionId, cancelledDecisionId: input.cancelledDecisionId },
        "failed to release post-cancel owner wakeup claim");
    }
    return false;
  }
}

export async function canEmitSystemBackstopCard(db: Db, input: MissionOwnerScopeInput & {
  wakeOwnerOnCancelDeferral?: boolean;
}): Promise<SystemBackstopGateDecision> {
  const scope = await resolveMissionOwnerScope(db, input);
  const execution = await hasActiveMissionOwnerExecutionWithScope(db, input, scope);
  if (execution.active) {
    return "runId" in execution
      ? { allow: false, reason: "owner_run_active", runId: execution.runId }
      : { allow: false, reason: "owner_wakeup_active", wakeupId: execution.wakeupId };
  }
  const pendingCards = await db.select({
    id: operatorDecisions.id, requestKey: operatorDecisions.requestKey, sourceType: operatorDecisions.sourceType,
    sourceId: operatorDecisions.sourceId, definition: operatorDecisions.definition,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, input.companyId), eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
    eq(operatorDecisions.status, "pending"), sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`,
  )).orderBy(desc(operatorDecisions.createdAt));
  for (const card of pendingCards) {
    if (!(await isMechanicalSystemBackstopCard(db, input.companyId, card)) && !isBlankGenericFallbackMissionHumanCard(card)) {
      return { allow: false, reason: "owner_card_pending", operatorDecisionId: card.id };
    }
  }
  const [cancelledCard] = await db.select({ id: operatorDecisions.id, cancelledAt: operatorDecisions.cancelledAt })
    .from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, input.companyId), eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
      eq(operatorDecisions.status, "cancelled"), isNotNull(operatorDecisions.cancelledAt),
      sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`,
    )).orderBy(desc(operatorDecisions.cancelledAt), desc(operatorDecisions.id)).limit(1);
  if (!cancelledCard?.cancelledAt || scope.agentIds.length === 0) return { allow: true };
  const cancelledAt = cancelledCard.cancelledAt;
  const [freshRun] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), inArray(heartbeatRuns.agentId, scope.agentIds), scope.runScope,
    or(
      gt(heartbeatRuns.startedAt, cancelledAt),
      and(inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out"]), gt(heartbeatRuns.finishedAt, cancelledAt)),
    ),
  )).limit(1);
  if (freshRun) return { allow: true };
  const key = postCancelOwnerWakeKey(cancelledCard.id);
  const [escapeWake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.idempotencyKey, key),
    inArray(agentWakeupRequests.status, ["skipped", "failed"]),
  )).limit(1);
  if (escapeWake) return { allow: true };
  if (input.wakeOwnerOnCancelDeferral !== false && !is(db, PgTransaction) && scope.ownerAgentId) {
    await wakeMissionOwnerForPostCancelTurn(db, {
      companyId: input.companyId, missionId: input.missionId, ownerAgentId: scope.ownerAgentId,
      cancelledDecisionId: cancelledCard.id,
    });
  }
  return { allow: false, reason: "owner_turn_pending_after_cancel", cancelledDecisionId: cancelledCard.id, cancelledAt };
}

async function hasActiveMissionOwnerExecutionWithScope(db: Db, input: MissionOwnerScopeInput,
  scope: Awaited<ReturnType<typeof resolveMissionOwnerScope>>): Promise<{ active: true; runId: string } | { active: true; wakeupId: string } | { active: false }> {
  if (scope.agentIds.length === 0) return { active: false };
  const anchorIssueIds = uniqueStrings(input.anchorIssueIds ?? []);
  const staleCutoff = new Date((input.now ?? new Date()).getTime() - OWNER_EXECUTION_STALE_AFTER_MS);
  const missionScopedAnchorIssueIds = anchorIssueIds.length > 0
    ? (await db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId), inArray(issues.id, anchorIssueIds),
    ))).map((row) => row.id)
    : [];
  const inFlightClause = await lifecycleInFlightClause(db);
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), inArray(heartbeatRuns.agentId, scope.agentIds),
    // lifecycleInFlightClause can include terminal-unsettled v1 rows; this probe requires live execution.
    inArray(heartbeatRuns.status, ["queued", "running"]), inFlightClause, gte(heartbeatRuns.updatedAt, staleCutoff), scope.runScope,
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
  if (run) return { active: true, runId: run.id };
  const wakeupScope = or(
    eq(agentWakeupRequests.missionId, input.missionId),
    uuidAwareTextEqualitySql(sql`${agentWakeupRequests.payload} ->> 'missionId'`, input.missionId),
    ownerMissionIssueExistsSql("agent_wakeup_requests", input.companyId, input.missionId),
    ...(missionScopedAnchorIssueIds.length > 0 ? [inArray(agentWakeupRequests.issueId, missionScopedAnchorIssueIds)] : []),
  );
  const [wakeup] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), inArray(agentWakeupRequests.agentId, scope.agentIds),
    inArray(agentWakeupRequests.status, [...ACTIVE_OWNER_WAKEUP_STATUSES]), isNull(agentWakeupRequests.finishedAt),
    gte(agentWakeupRequests.updatedAt, staleCutoff), wakeupScope,
  )).orderBy(desc(agentWakeupRequests.requestedAt)).limit(1);
  return wakeup ? { active: true, wakeupId: wakeup.id } : { active: false };
}

/**
 * Structured liveness probe for the mission owner agent only. Non-owner worker
 * activity must never suppress owner escalation, while stale/zombie owner rows
 * must remain recoverable by the existing reaper and supervision paths.
 */
export async function hasActiveMissionOwnerExecution(db: Db, input: MissionOwnerScopeInput) {
  return hasActiveMissionOwnerExecutionWithScope(db, input, await resolveMissionOwnerScope(db, input));
}
