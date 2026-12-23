// Owner-recovery authorization preserves the existing lock, validation and checkout order.
// Submission normalization is supplied by the API; this module does not write decisions.
import type { Db } from "@paperwork/db";
import type { MissionOwnerDecisionSubmit } from "@paperwork/shared";
import { agents, heartbeatRuns, issues, missions, workflowTransitionEvents } from "@paperwork/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { conflict, forbidden, unauthorized } from "../../errors.js";
import { issueService } from "../issues.js";
import { readOwnerToolIdentity } from "./owner-human-request-authority.js";
import type { OwnerHumanTx } from "./owner-human-request-contract.js";
import { assertOwnerRecoveryTarget, cancelOwnerHumanCard } from "./owner-recovery-target.js";
import { toolRecoveryDecisionEffect } from "./owner-tool-recovery-eligibility.js";
import { ownerRecoveryActorFailure, ownerRecoveryIssueFailure, ownerRecoveryOwnerMatches, ownerRecoverySourceMatches, ownerRecoveryIdentityMatches, ownerRecoveryOversightDecisionFailure, ownerRecoveryOversightRunIsActive } from "./owner-recovery-submission-guards.js";
import type { OwnerRecoveryApiActor } from "./mission-owner-recovery-agent-api.js";
import type { MissionOwnerDecisionSubmission } from "./mission-owner-recovery-ledger.js";
import { consumeOwnerHumanResponse } from "./owner-human-response.js";
import { qaCapSupervisionScope } from "./mission-owner-decision-read.js";

type OwnerRecoveryApiAuthDependencies = {
  readonly toSubmission: (data: MissionOwnerDecisionSubmit, oversight?: boolean) => MissionOwnerDecisionSubmission;
};

export async function authorizeOwnerRecoveryApi(db: Db, issueId: string, actor: OwnerRecoveryApiActor,
  data: MissionOwnerDecisionSubmit, { toSubmission }: OwnerRecoveryApiAuthDependencies) {
  const actorFailure = ownerRecoveryActorFailure(actor);
  if (actorFailure === "agent_required") throw forbidden("Agent authentication required");
  if (actorFailure === "run_required" || !actor.runId) throw unauthorized("Agent run id required");
  if (!actor.agentId) throw forbidden("Agent authentication required");

  // A response run owns the C08 authority prefix before this authorizer locks its issue.
  // The public submitter wraps this function and its ledger write in one transaction, so a
  // later authorization or decision-write failure rolls this consumption record back too.
  const [responseRun] = await db.select().from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, actor.runId)).limit(1);
  if (responseRun) await consumeOwnerHumanResponse(db, responseRun);

  const [issue] = await db.select({
    id: issues.id,
    companyId: issues.companyId,
    missionId: issues.missionId,
    originKind: issues.originKind,
    originId: issues.originId,
    identifier: issues.identifier,
    title: issues.title,
    assigneeAgentId: issues.assigneeAgentId,
    description: issues.description,
  }).from(issues).where(eq(issues.id, issueId)).limit(1);
  if (!issue) return null;
  const isOversight = issue.originKind === "mission_main_executor_oversight";
  const issueFailure = ownerRecoveryIssueFailure(issue);
  if (issueFailure === "unblock_required" && !isOversight) {
    throw conflict("Owner-recovery decision API can only be used for mission-owner unblock issues");
  }
  if (issueFailure === "mission_required") {
    throw conflict("Owner-recovery decision API requires a mission-scoped owner-action issue");
  }
  // Validate decisions and oversight restrictions in this transaction before any checkout adoption.
  toSubmission(data, isOversight);
  const decisionFailure = ownerRecoveryOversightDecisionFailure(issue, data.decision, data.recoveryTarget);
  if (decisionFailure === "decision_not_allowed") {
    throw conflict("Oversight submissions may only request human input, escalate, or record no_action_waiting");
  }
  if (decisionFailure === "recovery_target_not_allowed") {
    throw conflict("Oversight submissions cannot include a recovery target");
  }
  // [fail closed] owner-action issue 는 반드시 mission scope 를 가져야 한다. missionId 가 없거나
  //   matching mission row 가 없으면 결정을 영속화하지 않는다(null-mission decision 금지).
  if (!issue.missionId) {
    throw conflict("Owner-recovery decision API requires a mission-scoped owner-action issue");
  }
  const [mission] = await db.select({ ownerAgentId: missions.ownerAgentId, status: missions.status })
    .from(missions)
    .where(and(eq(missions.id, issue.missionId), eq(missions.companyId, issue.companyId)))
    .limit(1).for("update");
  if (isOversight && (mission?.status === "completed" || mission?.status === "cancelled")) {
    throw conflict("Completed or cancelled missions cannot accept oversight submissions");
  }
  if (!ownerRecoveryOwnerMatches(mission, actor.agentId)) {
    throw forbidden("Only the mission owner agent may submit owner-recovery decisions");
  }
  let sourceHidden = false;
  let sourceIssueId: string | null = null;
  let sourceIssueOriginKind: string | null = null;
  let sourceIssueOriginRunId: string | null = null;
  if (!isOversight) {
    sourceIssueId = issue.originId;
    if (!sourceIssueId) {
      throw conflict("Owner-recovery decision API requires a source issue in the same company and mission");
    }
    const [sourceIssue] = await db.select({ missionId: issues.missionId, originKind: issues.originKind, originRunId: issues.originRunId, hiddenAt: issues.hiddenAt })
      .from(issues)
      .where(and(eq(issues.id, sourceIssueId), eq(issues.companyId, issue.companyId)))
      .limit(1).for("share");
    if (!ownerRecoverySourceMatches(sourceIssue, issue.missionId)) {
      throw conflict("Owner-recovery decision API requires a source issue in the same company and mission");
    }
    sourceHidden = Boolean(sourceIssue.hiddenAt);
    sourceIssueOriginKind = sourceIssue.originKind;
    sourceIssueOriginRunId = sourceIssue.originRunId;
  }
  // Validate every candidate before checkout; human decisions retain optional target semantics.
  const tool = await readOwnerToolIdentity(db as unknown as OwnerHumanTx, issue.companyId, issue.missionId, issue.id);
  if (tool && data.decision !== "cancel_human_card" && ((data.recoveryTarget && (data.recoveryTarget.kind !== "tool_step"
    || data.recoveryTarget.workflowRunId !== tool.workflowRunId || data.recoveryTarget.stepRunId !== tool.stepRunId))
    || (toolRecoveryDecisionEffect(data.decision) !== "no_tool_action" && data.recoveryTarget?.kind !== "tool_step"))) {
    throw conflict("Tool recovery decisions require an exact tool-step recovery target", {
      reason: "owner_recovery_tool_target_required",
    });
  }
  // The issuing heartbeat resolves inside this owner-action issue's mission, NOT the recovery target.
  // Check before assertCheckoutOwner: it can adopt or repair a stale checkout lock.
  await assertOwnerRecoveryTarget(db, issue.companyId, issue.missionId, data.recoveryTarget);
  const [heartbeat] = await db.select().from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, actor.runId)).limit(1).for("share");
  const [heartbeatIssue] = heartbeat?.issueId && heartbeat.issueId !== issue.id
    ? await db.select({ companyId: issues.companyId, missionId: issues.missionId, originKind: issues.originKind }).from(issues)
      .where(eq(issues.id, heartbeat.issueId)).limit(1).for("share")
    : [];
  const [currentIssue] = await db.select().from(issues)
    .where(eq(issues.id, issue.id)).limit(1).for("update");
  const [capClaim] = issue.missionId ? await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, issue.companyId), eq(workflowTransitionEvents.missionId, issue.missionId),
      eq(workflowTransitionEvents.issueId, issue.id), eq(workflowTransitionEvents.eventType, "qa_cap_oversight_claim"),
      eq(workflowTransitionEvents.layer, "workflow_validation"))).limit(1) : [];
  const identityMatches = ownerRecoveryIdentityMatches({ heartbeat, heartbeatIssue, issue, currentIssue, agentId: actor.agentId });
  if (!identityMatches || capClaim) {
    // A live owner may check out a cap action from its supervision run. Require
    // the exact existing checkout, plus the runtime claim; never adopt a lock here.
    const sameAnchor = ownerRecoveryIdentityMatches({
      heartbeat: heartbeat ? { ...heartbeat, issueId: issue.id } : undefined,
      issue, currentIssue, agentId: actor.agentId,
    });
    // [공유 엄격 조건] 감독/직접 경로 모두에 동일하게 적용한다. assertCheckoutOwner 보다
    //   먼저 평가해야 한다 — 그 함수는 오래된 체크아웃 잠금을 복구/인수할 수 있으므로,
    //   엄격 조건이 뒤에 있으면 거부가 잠금 복구로 우회된다.
    const strictScope = actor.actorId === actor.agentId
      && mission.status === "active" && heartbeat?.status === "running"
      && !sourceHidden && !currentIssue?.hiddenAt && currentIssue?.status === "in_progress"
      && currentIssue.assigneeAgentId === actor.agentId && currentIssue.checkoutRunId === actor.runId;
    // [직접 경로] cap wake(qa_rework_cap_oversight_created)은 owner run 을 cap issue 자체에
    //   올린다. heartbeat.issueId === issue.id + 동일 이슈 full identity(대체 issueId 없음)만
    //   인정한다 — match 함수 단독은 source-issue run(unblock 의 origin 경로)도 통과시키므로
    //   충분하지 않다. claim 은 감독 경로와 같은 기계 계약(payload kind, payload workflowRunId =
    //   claim 의 workflow_run_id)과 살아있는 agent 상태를 요구하고, 같은 company/mission/issue
    //   스코프는 위 capClaim lookup 이 이미 강제한다. 검사는 direct predicate 안에 둔다 —
    //   claim 이 없으면 여기 도달하지 않고 일반 경로가 그대로 유지된다.
    const directScope = heartbeat?.issueId === issue.id && identityMatches && strictScope
      ? await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
        .innerJoin(agents, and(eq(agents.id, actor.agentId), eq(agents.companyId, issue.companyId)))
        .where(and(eq(workflowTransitionEvents.companyId, issue.companyId), eq(workflowTransitionEvents.missionId, issue.missionId),
          eq(workflowTransitionEvents.issueId, issue.id), eq(workflowTransitionEvents.eventType, "qa_cap_oversight_claim"),
          eq(workflowTransitionEvents.layer, "workflow_validation"),
          sql`${workflowTransitionEvents.payload} ->> 'kind' = 'qa_cap_oversight_claim'`,
          sql`${workflowTransitionEvents.payload} ->> 'workflowRunId' = ${workflowTransitionEvents.workflowRunId}::text`,
          inArray(agents.status, ["active", "idle", "running"]))).limit(1)
      : [];
    const [capScope] = sameAnchor && strictScope
      ? await db.select({ id: issues.id }).from(issues)
        .innerJoin(agents, and(eq(agents.id, actor.agentId), eq(agents.companyId, issue.companyId)))
        .where(and(eq(issues.id, issue.id), inArray(agents.status, ["active", "idle", "running"]),
          qaCapSupervisionScope({ companyId: issue.companyId, missionId: issue.missionId,
            ownerIssueId: issue.id, supervisionIssueId: heartbeat.issueId }))).limit(1)
      : [];
    if (!directScope.length && !capScope) {
      throw conflict("Owner-recovery submission requires the same company, agent and owner-action heartbeat", {
        reason: "owner_recovery_submission_identity_mismatch",
      });
    }
  }
  // Cross-issue source/supervision wakes may use only the checkout they already hold.
  // assertCheckoutOwner below may repair a stale same-issue lock, but it must never adopt
  // a different owner-action issue merely because mission and agent identity match.
  if (heartbeat?.issueId !== issue.id && currentIssue?.checkoutRunId !== actor.runId) {
    throw conflict("Owner-recovery submission requires the same company, agent and owner-action heartbeat", {
      reason: "owner_recovery_submission_identity_mismatch",
    });
  }
  if (isOversight && !ownerRecoveryOversightRunIsActive(heartbeat)) {
    throw conflict("Oversight submissions require the current running heartbeat");
  }
  if (tool && (sourceHidden || mission.status === "completed" || mission.status === "cancelled" || currentIssue?.hiddenAt
    || currentIssue?.assigneeAgentId !== mission.ownerAgentId || ["done", "cancelled"].includes(currentIssue.status))) {
    throw conflict("Tool recovery card is no longer an active mission-owner anchor");
  }
  await issueService(db).assertCheckoutOwner(issue.id, actor.agentId, actor.runId);
  if (data.decision === "cancel_human_card" && data.recoveryTarget?.kind === "human_card") {
    await cancelOwnerHumanCard(db, issue.companyId, issue.missionId, data.recoveryTarget, data.reason);
  }
  return {
    issue,
    ownerAgentId: mission.ownerAgentId,
    sourceIssueId,
    sourceIssueOriginKind,
    sourceIssueOriginRunId,
    // [D5 anchor] FOR UPDATE 잠금 하의 결정 시점 이슈 상태 — 카드 targetSnapshot 앵커(issueStatus).
    ownerIssueStatus: currentIssue?.status ?? null,
    isOversight,
  };
}
