import { issues, operatorDecisions, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { logger } from "../../middleware/logger.js";
import type { MissionRow } from "../missions.js";
import { admitHumanCardForSource } from "./human-card-admission.js";
import {
  createMissionOwnerHumanInputDecisionCard,
  MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE,
} from "./mission-owner-human-input-card.js";
import { isTerminalIssueStatus } from "./mission-owner-recovery-comments.js";
import { TERMINAL_RECOVERY_ACTION_OPTIONS } from "./terminal-recovery-card-options.js";
import type { IssueRow } from "./shared-types.js";
import { MAX_SOURCE_ANCHORS } from "./unblock-source-eligibility.js";

const OWNER_UNBLOCK_CAP_ESCALATION_EVENT = "mission_owner_unblock_cap_escalation";

export type OwnerUnblockCapEscalation = {
  decisionEventId: string;
  oversightIssue: IssueRow;
  latestAnchor: IssueRow;
  visibleAnchors: number;
  workflowRunId: string | null;
  claimed: boolean;
};

export async function ensureOwnerUnblockCapEscalation(db: Db, input: {
  mission: MissionRow;
  source: IssueRow;
  latestAnchor: IssueRow;
  visibleAnchors: number;
  workflowRunId: string | null;
}): Promise<OwnerUnblockCapEscalation | null> {
  const { mission, source, latestAnchor } = input;
  const [pendingMissionCard] = await db.select({ id: operatorDecisions.id }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, mission.companyId),
    eq(operatorDecisions.status, "pending"),
    eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
    sql`${operatorDecisions.sourceContext}->>'missionId' = ${mission.id}`)).limit(1);
  if (pendingMissionCard) return null;

  const admission = await admitHumanCardForSource(db, mission.companyId, source.id);
  if (!admission.admit) return null;
  const [oversight] = await db.select().from(issues).where(and(
    eq(issues.companyId, mission.companyId), eq(issues.missionId, mission.id),
    eq(issues.originKind, "mission_main_executor_oversight"), isNull(issues.hiddenAt)))
    .orderBy(asc(issues.createdAt), asc(issues.id)).limit(1);
  if (!oversight || oversight.assigneeAgentId !== mission.ownerAgentId || isTerminalIssueStatus(oversight.status)) {
    return null;
  }

  const idempotencyKey = `owner-unblock-cap-escalation:v1:${mission.id}:${source.id}`;
  const claimed = await db.insert(workflowTransitionEvents).values({
    companyId: mission.companyId,
    missionId: mission.id,
    workflowRunId: input.workflowRunId,
    issueId: latestAnchor.id,
    eventType: OWNER_UNBLOCK_CAP_ESCALATION_EVENT,
    layer: "mission_owner_recovery",
    fromStatus: "blocked",
    toStatus: "escalated",
    decision: "escalate",
    reason: "owner_unblock_anchor_cap_exhausted",
    reasonCode: OWNER_UNBLOCK_CAP_ESCALATION_EVENT,
    correlationId: latestAnchor.id,
    idempotencyKey,
    payload: {
      kind: OWNER_UNBLOCK_CAP_ESCALATION_EVENT,
      ownerActionIssueId: latestAnchor.id,
      anchorIssueId: oversight.id,
      sourceIssueId: source.id,
      workflowRunId: input.workflowRunId,
      visibleAnchors: input.visibleAnchors,
      cap: MAX_SOURCE_ANCHORS,
    },
  }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });
  const [event] = claimed.length > 0 ? claimed : await db.select({ id: workflowTransitionEvents.id })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, mission.companyId),
      eq(workflowTransitionEvents.idempotencyKey, idempotencyKey))).limit(1);
  if (!event) return null;
  return {
    decisionEventId: event.id,
    oversightIssue: oversight,
    latestAnchor,
    visibleAnchors: input.visibleAnchors,
    workflowRunId: input.workflowRunId,
    claimed: claimed.length > 0,
  };
}

export async function createOwnerUnblockCapEscalationCard(db: Db, input: {
  mission: MissionRow;
  source: IssueRow;
  escalation: OwnerUnblockCapEscalation;
}): Promise<void> {
  const { mission, source, escalation } = input;
  if (escalation.claimed) {
    logger.warn({ missionId: mission.id, sourceIssueId: source.id,
      anchors: escalation.visibleAnchors, ownerActionIssueId: escalation.latestAnchor.id,
      oversightIssueId: escalation.oversightIssue.id },
      "owner unblock anchor cap exhausted; ensuring one mission-level operator escalation surface");
  }
  try {
    await createMissionOwnerHumanInputDecisionCard(db, {
      companyId: mission.companyId,
      missionId: mission.id,
      decisionEventId: escalation.decisionEventId,
      decision: "escalate",
      ownerActionIssueId: escalation.oversightIssue.id,
      ownerActionIssueStatus: escalation.oversightIssue.status,
      requestedByAgentId: mission.ownerAgentId,
      actorType: "system",
      reason: [
        `Source ${source.identifier ?? source.id} remains blocked after ${escalation.visibleAnchors} terminal owner-unblock anchors.`,
        "Automatic owner-anchor renewal is capped; human operator direction is required before any further retry, replan, reassignment, or cancellation.",
      ].join("\n"),
      nextAction: "Human operator must choose a recovery path (retry with revised input, replan, reassign, or cancel). Automatic owner-anchor continuation is exhausted.",
      evidence: [
        `source=${source.identifier ?? source.id}`,
        `latest-anchor=${escalation.latestAnchor.identifier ?? escalation.latestAnchor.id}`,
        `visible-anchors=${escalation.visibleAnchors}`,
        `cap=${MAX_SOURCE_ANCHORS}`,
      ].join("; "),
      issueTitle: escalation.oversightIssue.title,
      issueIdentifier: escalation.oversightIssue.identifier,
      sourceIssueId: source.id,
      workflowRunId: escalation.workflowRunId,
      structuredOptions: TERMINAL_RECOVERY_ACTION_OPTIONS.map((option) => ({ ...option })),
      prerequisiteNotice: "소스별 자동 언블록 앵커 상한이 소진되어 추가 자동 갱신 없이 운영자 방향 결정이 필요합니다.",
    });
  } catch (error) {
    logger.warn({ err: error, missionId: mission.id, sourceIssueId: source.id,
      decisionEventId: escalation.decisionEventId },
      "failed to create owner unblock cap escalation human card");
  }
}
