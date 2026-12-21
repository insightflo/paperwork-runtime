// Structured owner-recovery submission. Authorization/checkout, durable request facts and
// human-card materialization commit together under the mission lock.
import { issues, workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import type { MissionOwnerDecisionSubmit } from "@paperwork/shared";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { badRequest, conflict, HttpError, unprocessable } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { ownerDecisionRequestsHuman } from "./owner-tool-recovery-eligibility.js";
import { authorizeOwnerRecoveryApi as authorizeOwnerRecoveryApiWithDependencies } from "./owner-recovery-api-auth.js";
import { recordMissionOwnerDecision, type RecordedMissionOwnerDecision } from "./mission-owner-recovery-ledger.js";
import { MISSION_OWNER_DECISION_OPTIONS } from "./mission-owner-recovery-events.js";
import { publishHumanOperatorRequestEvent } from "./human-operator-alert-events.js";
import { completeUnblockActionWithSourceHandback } from "./owner-action-completion.js";
import { extractQaCapProducerIssueRef, isQaReworkCapOversightIssue } from "./qa-rework-cap-oversight.js";
import { bumpPendingMissionHumanCard, createMissionOwnerHumanInputDecisionCard } from "./mission-owner-human-input-card.js";
import { evaluatePendingMissionHumanCardsForOwnerSubmission } from "./system-backstop-card-supersede.js";
import { admitHumanCardForSource } from "./human-card-admission.js";
import { hasConcreteHumanCardContent, assertOwnerHumanSubmissionAdmission } from "./owner-human-card-admission-guards.js";
import { assessEscalationSubmissionQuality, type EscalationSubmissionQualityAssessment } from "./escalation-submission-quality.js";
import { classifyNonRestartableFailure, MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED, SERVER_EXECUTABLE_CARD_ACTIONS, type CardActionRegistryEntry } from "./human-card-options-contract.js";
import { readOwnerHumanCurrent } from "./owner-human-request-state.js";
import { readMissionScheduleHorizon, shouldBlockPrematureScheduledHumanSubmission } from "./mission-schedule-horizon.js";
import { isExactOwnerHumanReplay, lockOwnerHumanSubmission, recordOwnerHumanSubmission, type OwnerHumanSubmissionInput } from "./owner-human-request-submit.js";
import { deriveResumeStartStep } from "./terminal-resume-from-decision.js";
import { runWithRecoveryPostCommitScope } from "../recovery/recovery-post-commit.js";
import { assembleResumePreview } from "../workflow/resume/preview.js";
import { loadResumeSignerFromEnv } from "../workflow/resume/signer.js";

export type OwnerRecoveryApiActor = {
  readonly actorType: "agent" | "user";
  readonly actorId: string;
  readonly agentId: string | null;
  readonly runId: string | null;
};

export type SubmittedEscalationQualitySummary = Pick<EscalationSubmissionQualityAssessment, "status" | "warnings" | "guidance">;

export type SubmittedMissionOwnerDecision = RecordedMissionOwnerDecision & {
  readonly lifetimeId?: string;
  readonly humanRequest?: NonNullable<MissionOwnerDecisionSubmit["humanRequest"]>;
  readonly operatorDecisionId?: string;
  readonly submissionQuality?: SubmittedEscalationQualitySummary;
};

function toSubmission(data: MissionOwnerDecisionSubmit, oversight = false): OwnerHumanSubmissionInput {
  const trimmed = (value: string | null | undefined): string | undefined => {
    const normalized = typeof value === "string" ? value.trim() : "";
    return normalized ? normalized : undefined;
  };
  if (!MISSION_OWNER_DECISION_OPTIONS.includes(data.decision)) {
    throw conflict(`Unsupported mission owner decision: ${data.decision}`);
  }
  if (data.structuredOptions !== undefined && !ownerDecisionRequestsHuman(data.decision)) {
    throw badRequest("structuredOptions requires decision=request_input or escalate");
  }
  if (data.humanRequest !== undefined && !ownerDecisionRequestsHuman(data.decision)) {
    throw badRequest("humanRequest requires decision=request_input or escalate");
  }
  const targetAgentId = trimmed(data.targetAgentId);
  const evidence = typeof data.evidence === "string"
    ? trimmed(data.evidence)
    : data.evidence ? JSON.stringify(data.evidence) : undefined;
  if (evidence && evidence.length > 4000) throw badRequest("evidence must serialize to at most 4000 characters");
  return {
    decision: data.decision,
    ...(data.humanRequest ? { humanRequest: data.humanRequest } : {}),
    ...(data.recoveryTarget ? { recoveryTarget: data.recoveryTarget } : {}),
    ...(!oversight && trimmed(data.sourceIssueRef) ? { sourceIssueRef: trimmed(data.sourceIssueRef) } : {}),
    ...(!oversight && trimmed(data.reworkTargetRef) ? { reworkTargetRef: trimmed(data.reworkTargetRef) } : {}),
    // Only the structured reassignment field supplies an assignee.
    ...(!oversight && targetAgentId ? { targetAgentId } : {}),
    ...(trimmed(data.reason) ? { reason: trimmed(data.reason) } : {}),
    ...(trimmed(data.nextAction) ? { nextAction: trimmed(data.nextAction) } : {}),
    ...(evidence ? { evidence } : {}),
    ...(trimmed(data.recommendedOptionId) ? { recommendedOptionId: trimmed(data.recommendedOptionId) } : {}),
    ...(trimmed(data.recommendationReason) ? { recommendationReason: trimmed(data.recommendationReason) } : {}),
    ...(data.structuredOptions ? { structuredOptions: data.structuredOptions } : {}),
  };
}

export async function authorizeOwnerRecoveryApi(db: Db, issueId: string, actor: OwnerRecoveryApiActor,
  data: MissionOwnerDecisionSubmit) {
  return authorizeOwnerRecoveryApiWithDependencies(db, issueId, actor, data, { toSubmission });
}

export async function submitMissionOwnerDecision(input: {
  readonly db: Db;
  readonly issueId: string;
  readonly actor: OwnerRecoveryApiActor;
  readonly data: MissionOwnerDecisionSubmit;
}): Promise<SubmittedMissionOwnerDecision> {
  const committed = await runWithRecoveryPostCommitScope(input.db, () => input.db.transaction(async (tx) => {
    // Acquire the human scope's full native lock prefix before the existing authorizer can
    // lock an issue/step. Pointer locks are deliberately deferred until checkout is authorized.
    const humanAuthority = await lockOwnerHumanSubmission(tx, input.issueId, input.actor, input.data);
    const auth = await authorizeOwnerRecoveryApi(tx as unknown as Db, input.issueId, input.actor, input.data);
    if (!auth) throw conflict("Owner-recovery decision API can only be used for mission-owner unblock issues");
    const { issue, sourceIssueId, sourceIssueOriginKind, isOversight } = auth;
    const submission = toSubmission(input.data, isOversight);
    let effectiveSubmission = submission;
    if (submission.decision === "retry_source_issue" && isQaReworkCapOversightIssue(issue.description)) {
      const explicitTarget = (submission.reworkTargetRef ?? submission.sourceIssueRef ?? "").trim();
      if (!explicitTarget) {
        const derivedProducerRef = extractQaCapProducerIssueRef(issue.description);
        if (derivedProducerRef) {
          effectiveSubmission = { ...submission, reworkTargetRef: derivedProducerRef };
        } else {
          throw badRequest(
            'retry_source_issue on a QA rework-cap oversight issue requires "reworkTargetRef" (the producer issue id or identifier). It could not be derived from the issue description — include it explicitly and resubmit.',
          );
        }
      }
    }
    const needsHumanAlert = ownerDecisionRequestsHuman(effectiveSubmission.decision);
    if (needsHumanAlert && !humanAuthority) throw conflict("Owner-recovery human submission scope changed; resubmit");
    const isHumanReplay = needsHumanAlert && humanAuthority
      ? await isExactOwnerHumanReplay(humanAuthority, effectiveSubmission)
      : false;
    const submissionQuality = needsHumanAlert ? assessEscalationSubmissionQuality(effectiveSubmission) : null;
    if (needsHumanAlert && humanAuthority && !isHumanReplay) {
      if (submissionQuality?.status === "rejected_generic_only" || !hasConcreteHumanCardContent(effectiveSubmission)) {
        const isBlank = !effectiveSubmission.reason?.trim() && !effectiveSubmission.nextAction?.trim();
        const message = isBlank
          ? "사람 결정 카드(request_input/escalate)에는 구체적인 사유(reason) 또는 요청 행동(nextAction)이 필수입니다."
          : (submissionQuality?.guidance ?? "단순 확인·입력 요청 문구만으로는 사람 결정 카드를 상정할 수 없습니다.");
        throw unprocessable(message, {
          code: isBlank ? "human_card_reason_required" : "human_card_generic_escalation_rejected",
          missionId: humanAuthority.scope.missionId, decision: effectiveSubmission.decision,
          guidance: submissionQuality?.guidance ?? null,
          qualityWarnings: submissionQuality?.warnings ?? ["generic_only_escalation"],
        });
      }
      await assertOwnerHumanSubmissionAdmission(tx, {
        companyId: issue.companyId,
        missionId: humanAuthority.scope.missionId,
        decision: effectiveSubmission.decision,
        evidence: effectiveSubmission.evidence,
        authority: { targetKind: humanAuthority.scope.target.kind, sourceIssueId: humanAuthority.source?.id ?? null,
          workflowRunId: humanAuthority.run?.id ?? null, stepRunId: humanAuthority.step?.id ?? null, agentId: humanAuthority.agentId },
      });
    }
    // [R1 2026-11-08] Auto-recoverable source failures belong to retry/auto-recovery, not human cards (tool_step exempt).
    if (needsHumanAlert && sourceIssueId && humanAuthority?.scope.target.kind !== "tool_step") {
      const admission = await admitHumanCardForSource(tx, issue.companyId, sourceIssueId);
      if (!admission.admit) {
        throw unprocessable(
          "이 원천의 마지막 실패는 자동 복구 가능 원인입니다 — 사람 결정 카드를 발행하지 않습니다. 재시도·자동 회복 후에도 해결되지 않으면 새 근거와 함께 다시 제출하세요.",
          { code: "mission_owner_human_input_auto_recoverable", cause: admission.cause, runId: admission.runId, errorCode: admission.errorCode, sourceIssueId, decision: effectiveSubmission.decision },
        );
      }
    }
    // [R2] 오너-authored 대기 카드는 거부하고, 기계적 backstop/fallback 만 concrete 오너 카드가 원자 교체한다.
    let supersedeFallbackPending = false;
    if (needsHumanAlert && humanAuthority) {
      const pendingEvaluation = await evaluatePendingMissionHumanCardsForOwnerSubmission(tx as unknown as Db, {
        companyId: issue.companyId, missionId: humanAuthority.scope.missionId,
        submission: { reason: effectiveSubmission.reason, structuredOptions: effectiveSubmission.structuredOptions ?? null, humanRequest: effectiveSubmission.humanRequest ?? null },
      });
      if (pendingEvaluation.action === "supersede") {
        // 커밋 전에 미리 취소하지 않는다 — 카드 생성기가 같은 트랜잭션에서 회수+생성을 원자 수행한다.
        supersedeFallbackPending = true;
      } else if (pendingEvaluation.action === "block" && !isHumanReplay
        && effectiveSubmission.humanRequest !== undefined) {
        const pendingCard = pendingEvaluation.blockingCard;
        await bumpPendingMissionHumanCard(input.db, issue.companyId, humanAuthority.scope.missionId)
          .catch(() => undefined); // 진단 메타데이터 — 거부 처리에는 영향 없음
        throw unprocessable(
          "이 미션에는 답변 대기 중인 사람 결정 카드가 있습니다. 새 카드 대신 기존 카드가 처리될 때까지 기다려 주세요.",
          { code: "mission_owner_human_input_card_pending", pendingOperatorDecisionId: pendingCard.id, pendingRequestKey: pendingCard.requestKey, missionId: humanAuthority.scope.missionId, decision: effectiveSubmission.decision },
        );
      }
    }
    // [R3 2026-11-21] oversight 미해결 사람 상정 중복 게이트(replay·CAS 교체·legacy 동일 런 반복은 예외).
    if (needsHumanAlert && humanAuthority && isOversight && !isHumanReplay) {
      const current = await readOwnerHumanCurrent(humanAuthority);
      const namesCurrentLifetime = effectiveSubmission.humanRequest !== undefined
        && effectiveSubmission.humanRequest.expectedCurrentLifetimeId === current?.lifetime.lifetimeId;
      const legacyInPlaceRepeat = effectiveSubmission.humanRequest === undefined
        && current?.lifetime.identityMode === "legacy_exact"
        && current.lifetime.heartbeatRunId === humanAuthority.heartbeatRunId;
      if (current?.pointer.recoveryNeeded
        && current.pointer.anchorIssueId === issue.id
        && !namesCurrentLifetime
        && !legacyInPlaceRepeat) {
        throw unprocessable(
          "같은 이슈에 아직 해결되지 않은 사람 상정(escalate/request_input)이 있습니다. 새 제출 대신 기존 카드를 갱신하거나 처리될 때까지 기다려 주세요.",
          { code: "mission_owner_duplicate_human_submission", issueId: issue.id, missionId: humanAuthority.scope.missionId, pendingLifetimeId: current.pointer.lifetimeId, pendingRequestKey: current.pointer.requestKey, decision: effectiveSubmission.decision },
        );
      }
      // [R4 2026-11-21] 스케줄 지평 게이트: 다음 예정 실행이 있고 연속 실패 < 2이면 첫 실패 상정 차단.
      if (!namesCurrentLifetime && !legacyInPlaceRepeat) {
        const horizon = await readMissionScheduleHorizon(
          tx as unknown as Db, issue.companyId, humanAuthority.scope.missionId, new Date(), effectiveSubmission.evidence,
        );
        if (horizon && shouldBlockPrematureScheduledHumanSubmission(horizon)) {
          throw unprocessable(
            "이 미션은 스케줄이 다음 실행을 자동 생성합니다 — 첫 실패 사이클의 사람 상정은 성급합니다. 이 oversight 이슈에는 no_action_waiting을 기록하고, 연속 실패가 누적되면 그 근거와 함께 다시 상정하세요.",
            {
              code: "mission_owner_premature_human_submission",
              issueId: issue.id,
              missionId: humanAuthority.scope.missionId,
              workflowId: horizon.workflowId,
              consecutiveFailures: horizon.consecutiveFailures,
              nextScheduledRun: horizon.nextScheduledRunAt!.toISOString(),
              latestScheduledRunId: horizon.latestScheduledRunId,
              latestScheduledRunStatus: horizon.latestScheduledRunStatus,
              schedule: horizon.schedule,
              timezone: horizon.timezone,
              decision: effectiveSubmission.decision,
              suggestedDecision: "no_action_waiting",
            },
          );
        }
      }
    }
    if (needsHumanAlert && humanAuthority?.run?.id && !isHumanReplay
      && effectiveSubmission.structuredOptions?.some((o) => o.action === "restart_from_start" || o.action === "resume_run")) {
      const [failedStep] = await tx.select({ err: workflowStepRuns.lastDispatchErrorSummary })
        .from(workflowStepRuns).innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
        .where(and(eq(workflowRuns.companyId, issue.companyId), eq(workflowStepRuns.workflowRunId, humanAuthority.run.id),
          eq(workflowStepRuns.status, "failed"), isNotNull(workflowStepRuns.lastDispatchErrorSummary)))
        .orderBy(sql`${workflowStepRuns.lastDispatchErrorAt} desc nulls last`, sql`${workflowStepRuns.completedAt} desc nulls last`).limit(1);
      const failureClass = classifyNonRestartableFailure(
        [humanAuthority.step?.lastDispatchErrorSummary, failedStep?.err].filter(Boolean).join("\n"));
      const blocked = failureClass ? effectiveSubmission.structuredOptions.find((o) => {
        const spec = Object.hasOwn(SERVER_EXECUTABLE_CARD_ACTIONS, o.action)
          ? (SERVER_EXECUTABLE_CARD_ACTIONS as Record<string, CardActionRegistryEntry>)[o.action] : undefined;
        return spec?.disallowedFailures.includes(failureClass);
      }) : undefined;
      if (blocked) {
        throw unprocessable(`복구 불가 실패(${failureClass})에서 ${blocked.action} 선택지 불가`,
          { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED });
      }
    }
    const human = needsHumanAlert
      ? await recordOwnerHumanSubmission(humanAuthority!, effectiveSubmission)
      : null;
    const verifiedWorkflowRunId = human?.humanInputCardSpec.workflowRunId ?? null;
    let resumeEligible = false;
    if (verifiedWorkflowRunId) try {
      const startStepId = await deriveResumeStartStep(tx, verifiedWorkflowRunId);
      resumeEligible = startStepId !== null && (await assembleResumePreview(tx, {
        companyId: issue.companyId, missionId: issue.missionId!, workflowRunId: verifiedWorkflowRunId, startStepId,
      }, loadResumeSignerFromEnv())).preview.eligible;
    } catch { resumeEligible = false; }
    const recorded = human?.recorded ?? await recordMissionOwnerDecision({
      db: tx,
      issue: { id: issue.id, companyId: issue.companyId, missionId: issue.missionId! },
      submission: effectiveSubmission,
      sourceIssueId,
      heartbeatRunId: input.actor.runId,
    });
    let operatorDecisionId: string | undefined;
    if (human) {
      let card;
      try {
        card = await createMissionOwnerHumanInputDecisionCard(
          tx as unknown as Db,
          supersedeFallbackPending
            ? { ...human.humanInputCardSpec, allowSupersedeFallback: true, resumeEligible }
            : { ...human.humanInputCardSpec, resumeEligible },
        );
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(500, "mission_owner_human_input_card_failed", {
          code: "mission_owner_human_input_card_failed",
          decisionEventId: recorded.eventId,
        });
      }
      operatorDecisionId = card.decision.id;
    }
    return { recorded, human, humanAuthority, isHumanReplay, submissionQuality, issue, sourceIssueOriginKind, submission, operatorDecisionId };
  }));
  const { recorded, human, humanAuthority, isHumanReplay, submissionQuality, issue, sourceIssueOriginKind, submission, operatorDecisionId } = committed;
  if (human && humanAuthority && !isHumanReplay && submissionQuality && submissionQuality.warnings.length > 0) {
    logger.warn(
      { code: "owner_human_card_quality_warning", companyId: issue.companyId, missionId: humanAuthority.scope.missionId, decision: submission.decision, warnings: submissionQuality.warnings },
      "owner human card accepted with quality warnings",
    );
  }
  if (human?.humanInserted && human.humanPayload) publishHumanOperatorRequestEvent(issue.companyId, human.humanPayload);
  if (submission.decision === "recover_artifact" && submission.recoveryTarget?.kind !== "tool_step"
    && sourceIssueOriginKind === "workflow_execution") {
    const [beforeHandback] = await input.db.select({ status: issues.status, checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, issue.id)).limit(1);
    await completeUnblockActionWithSourceHandback(input.db, { unblockIssueId: issue.id, companyId: issue.companyId,
      actor: { agentId: input.actor.agentId }, workflowSyncSource: "mission_owner_recovery" });
    const [afterHandback] = await input.db.select({ status: issues.status }).from(issues).where(eq(issues.id, issue.id)).limit(1);
    if (beforeHandback && beforeHandback.status !== "done" && afterHandback?.status === "done") {
      const { heartbeatService } = await import("../heartbeat.js");
      await heartbeatService(input.db).finalizeLinkedRunsForIssueStatus({ issueId: issue.id, companyId: issue.companyId, status: "done",
        linkedRunIds: [beforeHandback.checkoutRunId, beforeHandback.executionRunId, input.actor.runId] });
    }
  }
  const qualitySummary = submissionQuality ? { status: submissionQuality.status, warnings: submissionQuality.warnings, guidance: submissionQuality.guidance } : undefined;
  return human ? { ...recorded, lifetimeId: human.lifetimeId, humanRequest: human.humanRequest, operatorDecisionId,
    ...(qualitySummary ? { submissionQuality: qualitySummary } : {}) } : recorded;
}
