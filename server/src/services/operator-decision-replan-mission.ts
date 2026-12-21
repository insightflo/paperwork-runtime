import { and, eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { activityLog, issues, missions, operatorDecisions } from "@paperwork/db";
import { conflict } from "../errors.js";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "./operator-decision-currentness.js";
import { logger } from "../middleware/logger.js";
import { createIssueRecord } from "./issue-create-records.js";
import { lockMissionTerminalFence } from "./missions/terminal-cleanup-fence.js";
import { formatCandidateRosterLines, listCompanyExecutionCandidates } from "./missions/mission-execution-candidates.js";
import { buildRevisionMissionPlanningDescription } from "./missions/mission-revision-planning.js";
import { missionPlanTemplateService } from "./missions/mission-plan-templates.js";
import {
  findAppliedReplanMarker,
  findOpenOwnerPlanningIssue,
  recordAppliedReplanMarker,
} from "./missions/owner-replan-application.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const REPLAN_MISSION_OPTION_ID = "replan-mission";
const RUNNABLE_PLAN_STATUSES = ["backlog", "todo", "in_progress", "in_review"];

export type ReplanMissionFromOperatorDecisionInput = {
  companyId: string;
  missionId: string;
  operatorDecisionId: string;
  resolvedByUserId: string;
};

type LockedMission = {
  id: string;
  companyId: string;
  ownerAgentId: string;
  title: string;
  description: string | null;
};

/** Direct replan applies only to submitted mission-owner input cards; a selected card must carry its mission scope. */
export function selectDirectReplanMission(
  result: { outcome: string; selectedOptionIds: string[] },
  card: { sourceType: string; sourceContext: { missionId?: string | null } },
): boolean {
  const selected = result.outcome === "submit" && result.selectedOptionIds.includes(REPLAN_MISSION_OPTION_ID)
    && card.sourceType === MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE;
  if (selected && !card.sourceContext.missionId) throw conflict("replan_mission_scope_missing");
  return selected;
}

type ReplanMaterialization = {
  planningIssueId: string | null;
  resultStatus: "created" | "reused" | "consumed";
};

function bindingChanged(input: ReplanMissionFromOperatorDecisionInput) {
  return conflict("Operator decision no longer selects replan-mission", {
    code: "operator_decision_binding_changed",
    operatorDecisionId: input.operatorDecisionId,
  });
}

/**
 * Materializes the owner [PLAN] work for a freshly resolved replan-mission decision inside the
 * caller's fenced transaction. The operator decision id is the idempotency anchor: one decision
 * contributes to at most one [PLAN] issue, and an already-open owner [PLAN] is reused, not duplicated.
 */
async function materializeReplanFromOperatorDecision(
  tx: Tx,
  input: ReplanMissionFromOperatorDecisionInput,
  mission: LockedMission,
): Promise<ReplanMaterialization> {
  const txDb = tx as unknown as Db;
  const [decision] = await tx.select({
    status: operatorDecisions.status,
    result: operatorDecisions.result,
    issueId: operatorDecisions.issueId,
    sourceContext: operatorDecisions.sourceContext,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, input.companyId),
    eq(operatorDecisions.id, input.operatorDecisionId),
  ));
  if (!decision || decision.status !== "resolved"
    || !decision.result?.selectedOptionIds.includes(REPLAN_MISSION_OPTION_ID)
    || decision.sourceContext.missionId !== input.missionId) throw bindingChanged(input);

  const ownerActionIssueId = decision.issueId;
  if (!ownerActionIssueId) throw conflict("replan_mission_scope_missing");
  const [ownerAction] = await tx.select({ id: issues.id }).from(issues).where(and(
    eq(issues.id, ownerActionIssueId),
    eq(issues.companyId, input.companyId),
    eq(issues.missionId, input.missionId),
  )).for("update");
  if (!ownerAction) throw conflict("replan_mission_scope_missing");

  const scope = { companyId: mission.companyId, missionId: mission.id };
  const marker = await findAppliedReplanMarker(txDb, { ...scope, decisionEventId: input.operatorDecisionId });
  if (marker) {
    const planningIssueId = typeof marker.payload?.planningIssueId === "string" ? marker.payload.planningIssueId : null;
    if (!planningIssueId) return { planningIssueId: null, resultStatus: "consumed" };
    const [planningIssue] = await tx.select().from(issues).where(and(
      eq(issues.companyId, mission.companyId),
      eq(issues.missionId, mission.id),
      eq(issues.id, planningIssueId),
    )).limit(1);
    const open = planningIssue && !planningIssue.hiddenAt
      && planningIssue.assigneeAgentId === mission.ownerAgentId
      && RUNNABLE_PLAN_STATUSES.includes(planningIssue.status);
    return open ? { planningIssueId, resultStatus: "reused" } : { planningIssueId: null, resultStatus: "consumed" };
  }

  const markerInput = { ...scope, ownerActionIssueId: ownerAction.id, decisionEventId: input.operatorDecisionId };
  const existing = await findOpenOwnerPlanningIssue(txDb, { ...scope, ownerAgentId: mission.ownerAgentId });
  if (existing) {
    await recordAppliedReplanMarker(txDb, { ...markerInput, planningIssueId: existing.id });
    return { planningIssueId: existing.id, resultStatus: "reused" };
  }

  const candidates = await listCompanyExecutionCandidates(txDb, mission.companyId);
  const planTemplateCatalog = await missionPlanTemplateService(txDb).list(mission.companyId, { includeDisabled: false });
  const description = await buildRevisionMissionPlanningDescription(txDb, {
    companyId: mission.companyId,
    missionId: mission.id,
    title: mission.title,
    description: mission.description,
    runnableCandidates: candidates,
    runnableRosterLines: formatCandidateRosterLines(candidates, mission.ownerAgentId),
    planTemplateCatalog,
  });
  const planningIssue = await createIssueRecord(tx, mission.companyId, {
    assigneeAgentId: mission.ownerAgentId,
    description,
    missionId: mission.id,
    originKind: "mission_main_executor_plan",
    originId: ownerAction.id,
    priority: "medium",
    status: "todo",
    title: `[PLAN] ${mission.title}`,
  }, false);
  await recordAppliedReplanMarker(txDb, { ...markerInput, planningIssueId: planningIssue.id });
  return { planningIssueId: planningIssue.id, resultStatus: "created" };
}

async function wakeOwnerForPlanningIssue(
  db: Db,
  input: ReplanMissionFromOperatorDecisionInput,
  ownerAgentId: string,
  planningIssueId: string,
): Promise<void> {
  try {
    // Lazy import: a static heartbeat import would pull the heartbeat graph into the resolve path.
    const { heartbeatService } = await import("./heartbeat.js");
    await heartbeatService(db).wakeup(ownerAgentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "mission_owner_planning_issue_created",
      idempotencyKey: `mission-owner-replan-wakeup:${input.missionId}:${planningIssueId}`,
      payload: { issueId: planningIssueId, missionId: input.missionId, mutation: "mission_main_executor_plan" },
      requestedByActorType: "system",
      requestedByActorId: "operator-decision-replan-mission",
      contextSnapshot: {
        issueId: planningIssueId,
        missionId: input.missionId,
        planningIssueId,
        operatorDecisionId: input.operatorDecisionId,
        source: "mission_owner_planning_issue_created",
        wakeReason: "mission_owner_planning_issue_created",
        forceFreshSession: true,
      },
    });
  } catch (error) {
    logger.warn({ err: error, companyId: input.companyId, missionId: input.missionId,
      operatorDecisionId: input.operatorDecisionId, planningIssueId },
      "post-commit owner wakeup for operator replan-mission failed");
  }
}

export async function withOperatorReplanMissionTransaction(
  db: Db,
  input: ReplanMissionFromOperatorDecisionInput,
  resolve: (tx: Tx) => Promise<boolean>,
): Promise<boolean> {
  const outcome = await db.transaction(async (tx) => {
    // Same lock order as direct cancel-mission (fence -> mission row -> decision CAS) so the two
    // direct commands serialize instead of deadlocking on the same mission.
    await lockMissionTerminalFence(tx, input.companyId, input.missionId);
    const [mission] = await tx.select({
      id: missions.id,
      companyId: missions.companyId,
      ownerAgentId: missions.ownerAgentId,
      title: missions.title,
      description: missions.description,
      status: missions.status,
    }).from(missions).where(and(
      eq(missions.companyId, input.companyId),
      eq(missions.id, input.missionId),
    )).for("update");
    if (!mission) throw conflict("replan_mission_scope_missing");
    const [card] = await tx.select({ status: operatorDecisions.status }).from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, input.companyId), eq(operatorDecisions.id, input.operatorDecisionId)));
    // Replays of an already-resolved card fall through to resolve() as a no-op even if the mission later ended.
    if (card?.status === "pending" && (mission.status === "completed" || mission.status === "cancelled")) {
      throw conflict("Mission is already terminal", {
        code: "mission_already_terminal",
        missionId: input.missionId,
        status: mission.status,
      });
    }
    const resolved = await resolve(tx);
    if (resolved !== true) return { resolved, ownerAgentId: mission.ownerAgentId, planningIssueId: null };
    const materialized = await materializeReplanFromOperatorDecision(tx, input, mission);
    await tx.insert(activityLog).values({
      companyId: input.companyId,
      actorType: "user",
      actorId: input.resolvedByUserId,
      action: "mission.owner_replan_applied",
      entityType: "mission",
      entityId: input.missionId,
      details: {
        schemaVersion: 1,
        missionId: input.missionId,
        operatorDecisionId: input.operatorDecisionId,
        reason: "operator_decision_replan_mission",
        planningIssueId: materialized.planningIssueId,
        resultStatus: materialized.resultStatus,
      },
    });
    return { resolved, ownerAgentId: mission.ownerAgentId, planningIssueId: materialized.planningIssueId };
  });
  if (outcome.resolved === true && outcome.planningIssueId) {
    await wakeOwnerForPlanningIssue(db, input, outcome.ownerAgentId, outcome.planningIssueId);
  }
  return outcome.resolved;
}
