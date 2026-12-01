import { and, eq } from "drizzle-orm";
import { activityLog, issueComments, issues, missions, operatorDecisions, workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import type { OwnerRecoveryTarget } from "./mission-owner-recovery-events.js";
import { ownerRecoveryRunMatches, ownerRecoveryStepMatches } from "./owner-recovery-submission-guards.js";


export async function cancelOwnerHumanCard(db: Db, companyId: string, missionId: string, target: Extract<OwnerRecoveryTarget, { kind: "human_card" }>, ownerReason?: string | null) {
  const reject = () => conflict("Owner-recovery target is missing, stale or outside the mission", { reason: "owner_recovery_target_mismatch" });
  const [mission] = await db.select({ ownerAgentId: missions.ownerAgentId }).from(missions)
    .where(and(eq(missions.id, missionId), eq(missions.companyId, companyId))).limit(1);
  const [card] = await db.select().from(operatorDecisions).where(and(
    eq(operatorDecisions.id, target.operatorDecisionId), eq(operatorDecisions.companyId, companyId),
  )).limit(1).for("update");
  const cardMissionId = card?.sourceContext && typeof card.sourceContext === "object"
    ? (card.sourceContext as Record<string, unknown>).missionId : null;
  const ownerAgentId = mission?.ownerAgentId;
  if (!ownerAgentId || !card || card.sourceType !== "mission_owner_human_input" || cardMissionId !== missionId) throw reject();
  if (card.status === "cancelled") return;
  if (card.status !== "pending") throw conflict("Owner human card is no longer pending", { reason: "owner_human_card_not_pending", status: card.status });
  const now = new Date();
  const updated = await db.update(operatorDecisions).set({ status: "cancelled", cancelledAt: now, updatedAt: now })
    .where(and(eq(operatorDecisions.id, card.id), eq(operatorDecisions.status, "pending"))).returning({ id: operatorDecisions.id });
  if (updated.length !== 1) throw conflict("Owner human card is no longer pending", { reason: "owner_human_card_not_pending", status: "terminal" });
  await db.insert(activityLog).values({
    companyId, actorType: "agent", actorId: ownerAgentId, agentId: ownerAgentId,
    action: "operator_decision.cancelled", entityType: "operator_decision", entityId: card.id,
    details: { schemaVersion: 1, operatorDecisionId: card.id, cancelledByActorType: "agent", cancelledByActorId: ownerAgentId,
      cancelledAt: now.toISOString(), reason: "owner_cancel_human_card", decision: "cancel_human_card", ...(ownerReason ? { ownerReason } : {}) },
  });
  if (card.issueId) await db.insert(issueComments).values({
    companyId, issueId: card.issueId, authorAgentId: ownerAgentId,
    body: `사람 결정 카드가 오너의 구조화된 cancel_human_card 결정으로 회수되었습니다. 카드: ${card.id}, 사유: owner_cancel_human_card`,
  });
}

// Called inside the submission transaction, after the mission lock and before checkout writes.
// Target links convey identity, never permission to dispatch or to consume recovery authority.
export async function assertOwnerRecoveryTarget(db: Db, companyId: string, missionId: string, target?: OwnerRecoveryTarget) {
  if (!target) return;
  const reject = () => conflict("Owner-recovery target is missing, stale or outside the mission", {
    reason: "owner_recovery_target_mismatch",
  });
  if (target.kind === "human_card") return;
  if (target.kind === "issue") {
    const [issue] = await db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.id, target.issueId), eq(issues.companyId, companyId), eq(issues.missionId, missionId),
    )).limit(1).for("share");
    if (!issue) throw reject();
    return;
  }
  const [run] = await db.select().from(workflowRuns).where(and(eq(workflowRuns.id, target.workflowRunId),
    eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId))).limit(1).for("update");
  if (!ownerRecoveryRunMatches(run, target)) throw reject();
  const [step] = await db.select().from(workflowStepRuns).where(and(eq(workflowStepRuns.id, target.stepRunId),
    eq(workflowStepRuns.workflowRunId, target.workflowRunId))).limit(1).for("update");
  if (!ownerRecoveryStepMatches(step, target)) throw reject();
}
