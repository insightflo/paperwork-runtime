import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, is, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { agentWakeupRequests, heartbeatRuns, issues, missions, operatorDecisions, workflowTransitionEvents, type Db } from "@paperwork/db";
import { isUuidLike } from "@paperwork/shared";
import { logger } from "../../middleware/logger.js";
import { lifecycleInFlightClause } from "../heartbeat-finalization/lifecycle-active.js";
import { uuidAwareTextEqualitySql } from "./mission-identity.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";

const ACTIVE_OWNER_WAKEUP_STATUSES = ["queued", "claimed", "deferred_issue_execution"] as const;
const MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE = "mission_owner_human_input";
const GENERIC_FALLBACK_SYMPTOM = "미션 진행이 멈춰 오너가 사람의 방향 결정을 요청했습니다.";
export const POST_CANCEL_OWNER_WAKE_EVENT = "post_cancel_owner_wake_requested";
export const PRE_BACKSTOP_OWNER_WAKE_EVENT = "pre_backstop_owner_wake_requested";
export const MECHANICAL_SYSTEM_BACKSTOP_EVENT_TYPES: ReadonlySet<string> = new Set([
  "mission_owner_dead_target_escalation", "mission_owner_unblock_cap_escalation", "terminal_mission_human_operator_report",
] as const);

// Matches the scheduler's active-execution timeout so a zombie owner run cannot
// suppress escalation forever; live runs refresh updated_at while executing.
const OWNER_EXECUTION_STALE_AFTER_MS = 15 * 60 * 1000;

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}
function ownerMissionIssueExistsSql(table: "heartbeat_runs" | "agent_wakeup_requests", companyId: string, missionId: string) {
  return sql`exists (select 1 from issues owner_scope_issue
    where owner_scope_issue.id = ${sql.raw(table)}.issue_id and owner_scope_issue.company_id = ${companyId}
      and owner_scope_issue.mission_id = ${missionId}
      and owner_scope_issue.origin_kind in ('mission_main_executor_oversight', 'mission_main_executor_unblock'))`;
}
export function postCancelOwnerWakeKey(decisionId: string) { return `post-cancel-owner-wake:${decisionId}`; }
export function preBackstopOwnerWakeKey(missionId: string, scopeKey: string) { return `pre-backstop-owner-wake:${missionId}:${scopeKey}`; }
export function preBackstopScopeKey(baseClaimKey: string, workflowRunId: string | null | undefined, failureObservedAt: Date) {
  return createHash("sha256").update(`${baseClaimKey}:${workflowRunId ?? "none"}:${failureObservedAt.toISOString()}`).digest("hex").slice(0, 16);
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
  | { allow: false; reason: "owner_turn_pending_after_cancel"; cancelledDecisionId: string; cancelledAt: Date }
  | { allow: false; reason: "owner_turn_pending_before_backstop"; scopeKey: string; failureObservedAt: Date };
export type MissionOwnerScopeInput = {
  companyId: string; missionId: string; ownerAgentId?: string | null; anchorIssueIds?: readonly string[]; now?: Date;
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
  return { ownerAgentId, agentIds, missionScopedAnchorIssueIds, runScope };
}
type MissionOwnerScope = Awaited<ReturnType<typeof resolveMissionOwnerScope>>;

type OwnerWakeTarget = { companyId: string; missionId: string; ownerAgentId: string; issueId?: string | null };
async function claimAndWakeMissionOwner(db: Db, input: OwnerWakeTarget & {
  eventType: string; idempotencyKey: string; wakeReason: string; extraPayload?: Record<string, unknown>;
}): Promise<boolean> {
  if (is(db, PgTransaction)) return false;
  const wakeIssueWhere = input.issueId
    ? and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId),
      notInArray(issues.status, ["done", "cancelled"]))
    : and(eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId),
      eq(issues.originKind, "mission_main_executor_oversight"), isNull(issues.hiddenAt), notInArray(issues.status, ["done", "cancelled"]));
  const wakeIssue = (await db.select({ id: issues.id, status: issues.status }).from(issues)
    .where(wakeIssueWhere).orderBy(asc(issues.createdAt), asc(issues.id)).limit(1))[0] ?? null;
  const wakeIssueId = wakeIssue?.id ?? input.issueId ?? null;
  const issueScope = wakeIssueId ? { issueId: wakeIssueId } : {};
  const extraPayload = input.extraPayload ?? {};
  const [claim] = await db.insert(workflowTransitionEvents).values({
    companyId: input.companyId, missionId: input.missionId, ...issueScope,
    eventType: input.eventType, layer: "mission_owner_recovery", idempotencyKey: input.idempotencyKey,
    decision: "wake", reasonCode: input.eventType,
    payload: { kind: input.eventType, ...issueScope, ...extraPayload },
  }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });
  if (!claim) return false;
  const wakePayload = { missionId: input.missionId, ...issueScope, ...extraPayload };
  const wakeContext = { missionId: input.missionId, ...issueScope, source: input.wakeReason, ...extraPayload };
  try {
    const { heartbeatService } = await import("../heartbeat.js");
    const wakeup = async (agentId: string, opts: Parameters<IssueAssignmentWakeupDeps["wakeup"]>[1]) => heartbeatService(db).wakeup(agentId, { ...opts, source: "automation" });
    if (wakeIssue && wakeIssue.status !== "backlog" && wakeIssue.status !== "blocked") {
      await queueIssueAssignmentWakeup({
        heartbeat: { wakeup }, issue: { id: wakeIssue.id, assigneeAgentId: input.ownerAgentId, status: wakeIssue.status },
        reason: input.wakeReason, mutation: input.eventType, contextSource: input.wakeReason,
        payload: wakePayload, contextSnapshot: wakeContext,
        idempotencyKey: input.idempotencyKey, requestedByActorType: "system", requestedByActorId: "system-backstop-gate", rethrowOnError: true,
      });
    } else {
      await wakeup(input.ownerAgentId, {
        triggerDetail: "system", reason: input.wakeReason, idempotencyKey: input.idempotencyKey,
        payload: wakePayload, requestedByActorType: "system", requestedByActorId: "system-backstop-gate", contextSnapshot: wakeContext,
      });
    }
    return true;
  } catch (error) {
    logger.warn({ err: error, missionId: input.missionId, eventType: input.eventType, ...extraPayload },
      "owner wakeup failed; releasing claim for retry");
    try {
      await db.delete(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.id, claim.id),
      ));
    } catch (cleanupError) {
      logger.warn({ err: cleanupError, missionId: input.missionId, eventType: input.eventType, ...extraPayload },
        "failed to release owner wakeup claim");
    }
    return false;
  }
}

export async function wakeMissionOwnerForPostCancelTurn(db: Db, input: OwnerWakeTarget & {
  cancelledDecisionId: string;
}): Promise<boolean> {
  return claimAndWakeMissionOwner(db, {
    ...input, eventType: POST_CANCEL_OWNER_WAKE_EVENT, idempotencyKey: postCancelOwnerWakeKey(input.cancelledDecisionId),
    wakeReason: "post_cancel_owner_turn_before_backstop", extraPayload: { cancelledDecisionId: input.cancelledDecisionId },
  });
}

export async function wakeMissionOwnerForPreBackstopTurn(db: Db, input: OwnerWakeTarget & {
  scopeKey: string; failureObservedAt: Date;
}): Promise<boolean> {
  return claimAndWakeMissionOwner(db, {
    ...input, eventType: PRE_BACKSTOP_OWNER_WAKE_EVENT,
    idempotencyKey: preBackstopOwnerWakeKey(input.missionId, input.scopeKey),
    wakeReason: "pre_backstop_owner_turn_before_backstop",
    extraPayload: { scopeKey: input.scopeKey, failureObservedAt: input.failureObservedAt.toISOString() },
  });
}

async function hasOwnerRunAfter(db: Db, input: MissionOwnerScopeInput, scope: MissionOwnerScope, cutoff: Date) {
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), inArray(heartbeatRuns.agentId, scope.agentIds), scope.runScope,
    or(
      gt(heartbeatRuns.startedAt, cutoff),
      and(inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out"]), gt(heartbeatRuns.finishedAt, cutoff)),
    ),
  )).limit(1);
  return Boolean(run);
}

async function hasTerminalOwnerWake(db: Db, companyId: string, idempotencyKey: string) {
  const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
    inArray(agentWakeupRequests.status, ["skipped", "failed", "cancelled", "timed_out"]),
  )).limit(1);
  return Boolean(wake);
}

export async function canEmitSystemBackstopCard(db: Db, input: MissionOwnerScopeInput & {
  wakeOwnerOnCancelDeferral?: boolean;
  preBackstopFailureObservedAt?: Date | null;
  preBackstopScopeKey?: string | null;
  wakeOwnerOnPreBackstopDeferral?: boolean;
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
  const hasPreBackstopGate = Boolean(input.preBackstopFailureObservedAt && input.preBackstopScopeKey);
  if (cancelledCard?.cancelledAt && scope.agentIds.length > 0) {
    const cancelledAt = cancelledCard.cancelledAt;
    const key = postCancelOwnerWakeKey(cancelledCard.id);
    const postCancelTurnObserved = await hasOwnerRunAfter(db, input, scope, cancelledAt)
      || await hasTerminalOwnerWake(db, input.companyId, key);
    if (!postCancelTurnObserved) {
      if (input.wakeOwnerOnCancelDeferral !== false && !is(db, PgTransaction) && scope.ownerAgentId) {
        await wakeMissionOwnerForPostCancelTurn(db, {
          companyId: input.companyId, missionId: input.missionId, ownerAgentId: scope.ownerAgentId,
          cancelledDecisionId: cancelledCard.id,
        });
      }
      return { allow: false, reason: "owner_turn_pending_after_cancel", cancelledDecisionId: cancelledCard.id, cancelledAt };
    }
  }
  if (!hasPreBackstopGate || scope.agentIds.length === 0) return { allow: true };
  const failureObservedAt = input.preBackstopFailureObservedAt!;
  const scopeKey = input.preBackstopScopeKey!;
  if (await hasOwnerRunAfter(db, input, scope, failureObservedAt)) return { allow: true };
  const key = preBackstopOwnerWakeKey(input.missionId, scopeKey);
  if (await hasTerminalOwnerWake(db, input.companyId, key)) return { allow: true };
  const staleClaimCutoff = new Date((input.now ?? new Date()).getTime() - OWNER_EXECUTION_STALE_AFTER_MS);
  const [staleClaim] = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.eventType, PRE_BACKSTOP_OWNER_WAKE_EVENT),
    eq(workflowTransitionEvents.idempotencyKey, key), lte(workflowTransitionEvents.createdAt, staleClaimCutoff),
  )).limit(1);
  if (staleClaim) return { allow: true };
  if (input.wakeOwnerOnPreBackstopDeferral !== false && !is(db, PgTransaction) && scope.ownerAgentId) {
    await wakeMissionOwnerForPreBackstopTurn(db, {
      companyId: input.companyId, missionId: input.missionId, ownerAgentId: scope.ownerAgentId,
      scopeKey, failureObservedAt,
    });
  }
  return { allow: false, reason: "owner_turn_pending_before_backstop", scopeKey, failureObservedAt };
}

async function hasActiveMissionOwnerExecutionWithScope(db: Db, input: MissionOwnerScopeInput,
  scope: MissionOwnerScope): Promise<{ active: true; runId: string } | { active: true; wakeupId: string } | { active: false }> {
  if (scope.agentIds.length === 0) return { active: false };
  const staleCutoff = new Date((input.now ?? new Date()).getTime() - OWNER_EXECUTION_STALE_AFTER_MS);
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
    ...(scope.missionScopedAnchorIssueIds.length > 0 ? [inArray(agentWakeupRequests.issueId, scope.missionScopedAnchorIssueIds)] : []),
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
