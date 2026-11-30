// Structured owner-recovery submission. Authorization/checkout and all durable request facts
// commit together. Card creation retains its existing post-commit recovery boundary.
import type { Db } from "@paperclipai/db";
import type { MissionOwnerDecisionSubmit } from "@paperclipai/shared";
import { badRequest, conflict, HttpError, unprocessable } from "../../errors.js";
import { ownerDecisionRequestsHuman } from "./owner-tool-recovery-eligibility.js";
import { authorizeOwnerRecoveryApi as authorizeOwnerRecoveryApiWithDependencies } from "./owner-recovery-api-auth.js";
import {
  recordMissionOwnerDecision,
  type RecordedMissionOwnerDecision,
} from "./mission-owner-recovery-ledger.js";
import { MISSION_OWNER_DECISION_OPTIONS } from "./mission-owner-recovery-events.js";
import { publishHumanOperatorRequestEvent } from "./human-operator-alert-events.js";
import { completeUnblockActionWithSourceHandback } from "./owner-action-completion.js";
import { extractQaCapProducerIssueRef, isQaReworkCapOversightIssue } from "./qa-rework-cap-oversight.js";
import {
  bumpPendingMissionHumanCard,
  createMissionOwnerHumanInputDecisionCard,
  findPendingMissionHumanCard,
  hasConcreteKoreanHumanReason,
  isGenericFallbackMissionHumanCard,
} from "./mission-owner-human-input-card.js";
import { admitHumanCardForSource } from "./human-card-admission.js";
import {
  findNewerActiveWorkflowRun,
  hasConcreteHumanCardContent,
  assertOwnerHumanSubmissionAdmission,
} from "./owner-human-card-admission-guards.js";
import { isExactOwnerHumanReplay } from "./owner-human-request-submit.js";
import { readOwnerHumanCurrent } from "./owner-human-request-state.js";
import { readMissionScheduleHorizon } from "./mission-schedule-horizon.js";
import {
  lockOwnerHumanSubmission,
  recordOwnerHumanSubmission,
  type OwnerHumanSubmissionInput,
} from "./owner-human-request-submit.js";

export type OwnerRecoveryApiActor = {
  readonly actorType: "agent" | "user";
  readonly actorId: string;
  readonly agentId: string | null;
  readonly runId: string | null;
};

export type SubmittedMissionOwnerDecision = RecordedMissionOwnerDecision & {
  readonly lifetimeId?: string;
  readonly humanRequest?: NonNullable<MissionOwnerDecisionSubmit["humanRequest"]>;
  readonly operatorDecisionId?: string;
};

function toSubmission(data: MissionOwnerDecisionSubmit, oversight = false): OwnerHumanSubmissionInput {
  const trimmed = (value: string | null | undefined): string | undefined => {
    const normalized = typeof value === "string" ? value.trim() : "";
    return normalized ? normalized : undefined;
  };
  if (!MISSION_OWNER_DECISION_OPTIONS.includes(data.decision)) {
    throw conflict(`Unsupported mission owner decision: ${data.decision}`);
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
  const committed = await input.db.transaction(async (tx) => {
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
    if (needsHumanAlert && !humanAuthority) {
      throw conflict("Owner-recovery human submission scope changed; resubmit");
    }
    if (needsHumanAlert && humanAuthority && !(await isExactOwnerHumanReplay(humanAuthority, effectiveSubmission))) {
      if (!hasConcreteHumanCardContent(effectiveSubmission)) {
        throw unprocessable(
          "사람 결정 카드(request_input/escalate)에는 구체적인 사유(reason) 또는 요청 행동(nextAction)이 필수입니다.",
          {
            code: "human_card_reason_required",
            missionId: humanAuthority.scope.missionId,
            decision: effectiveSubmission.decision,
          },
        );
      }
      await assertOwnerHumanSubmissionAdmission(tx, {
        companyId: issue.companyId,
        missionId: humanAuthority.scope.missionId,
        decision: effectiveSubmission.decision,
        evidence: effectiveSubmission.evidence,
        oversight: isOversight,
        systemEvidenceSatisfied: humanAuthority.scope.target.kind === "tool_step",
      });
      const candidateWorkflowRunId = humanAuthority.scope.target.kind === "tool_step"
        ? humanAuthority.scope.target.workflowRunId
        : (auth.sourceIssueOriginRunId ?? null);
      if (candidateWorkflowRunId) {
        const newerRun = await findNewerActiveWorkflowRun(
          tx,
          issue.companyId,
          humanAuthority.scope.missionId,
          candidateWorkflowRunId,
        );
        if (newerRun) {
          throw unprocessable(
            "이미 최신 활성 워크플로 런이 실행 중이므로 대체된 구 런에서는 새 사람 결정 카드를 생성하지 않습니다.",
            {
              code: "superseded_workflow_run",
              missionId: humanAuthority.scope.missionId,
              workflowRunId: candidateWorkflowRunId,
              newerWorkflowRunId: newerRun.newerWorkflowRunId,
              decision: effectiveSubmission.decision,
            },
          );
        }
      }
    }
    // [R1 2026-11-08] Auto-recoverable causes never justify a human decision card. If the
    // source's latest terminal run failed with a retryable/settlement-owned error code
    // (429·quota adapter_failed, stale_queued, issue_status_blocked) or is still unsettled,
    // the escalation is rejected — retry/auto-recovery owns it, not a human card.
    // tool_step 스코프는 이 억제를 건너뛴다 — 원천의 terminal 런은 복구 대상이 아니라
    // (tool-recovery-card.ts 경로와 동일한 판정 경계) 자동 회수 증거로 보지 않는다.
    // oversight 원천에는 더 이상 면제를 두지 않는다.
    if (needsHumanAlert && sourceIssueId && humanAuthority?.scope.target.kind !== "tool_step") {
      const admission = await admitHumanCardForSource(tx, issue.companyId, sourceIssueId);
      if (!admission.admit) {
        throw unprocessable(
          "이 원천의 마지막 실패는 자동 복구 가능 원인입니다 — 사람 결정 카드를 발행하지 않습니다. 재시도·자동 회복 후에도 해결되지 않으면 새 근거와 함께 다시 제출하세요.",
          {
            code: "mission_owner_human_input_auto_recoverable",
            cause: admission.cause,
            runId: admission.runId,
            errorCode: admission.errorCode,
            sourceIssueId,
            decision: effectiveSubmission.decision,
          },
        );
      }
    }
    // [R2 2026-11-08] 미션당 열린 사람 카드 1장: 이 미션에 pending 사람 결정 카드가 있으면
    // 새 사람 요청(lifetime 교체)을 거부하고 기존 카드에 반복 사실만 누적한다(안정 키 =
    // missionId+원인분류). 카드 생성/갱신 계약(C08)은 그대로 두고 제출 경로에서만 차단한다.
    // 동일 요청의 재전송(replay)은 기존 카드의 멱등 재생성이므로 통과시키고, legacy(무효)
    // 제출은 기존 identityRequired 계약을 그대로 따른다(moi1 중복 병합 계약이 이미 존재).
    let supersedeFallbackPending = false;
    if (needsHumanAlert && humanAuthority && effectiveSubmission.humanRequest) {
      const pendingCard = await findPendingMissionHumanCard(tx, issue.companyId, humanAuthority.scope.missionId);
      const canSupersedeFallback = Boolean(
        pendingCard
          && hasConcreteKoreanHumanReason(effectiveSubmission.reason)
          && isGenericFallbackMissionHumanCard(pendingCard),
      );
      if (canSupersedeFallback) {
        // [폴백 카드 교체 안전화] 커밋 전 트랜잭션에서 기존 카드를 미리 취소하지 않는다 —
        //   커밋 후 createMissionOwnerHumanInputDecisionCard 가 단일 트랜잭션에서 회수+생성을
        //   원자 수행하여 생성 실패 시에도 기존 pending 카드가 유실되지 않게 한다(재전송 replay 포함).
        supersedeFallbackPending = true;
      } else if (pendingCard && !(await isExactOwnerHumanReplay(humanAuthority, effectiveSubmission))) {
        await bumpPendingMissionHumanCard(input.db, issue.companyId, humanAuthority.scope.missionId)
          .catch(() => undefined); // 진단 메타데이터 — 거부 처리에는 영향 없음
        throw unprocessable(
          "이 미션에는 답변 대기 중인 사람 결정 카드가 있습니다. 새 카드 대신 기존 카드가 처리될 때까지 기다려 주세요.",
          {
            code: "mission_owner_human_input_card_pending",
            pendingOperatorDecisionId: pendingCard.id,
            pendingRequestKey: pendingCard.requestKey,
            missionId: humanAuthority.scope.missionId,
            decision: effectiveSubmission.decision,
          },
        );
      }
    }
    // [R3 2026-11-21] 같은 이슈 미해결 사람 상정 중복 게이트(oversight): 스케줄러가 런을
    // 재생성하는 oversight 이슈에서 같은 이슈(anchor)에 아직 recoveryNeeded 인 사람 요청이
    // 남아 있으면 새 사람 결정 제출을 거부한다 — 갱신·추가 근거는 기존 이벤트/카드에 둔다.
    // 예외는 기존 계약 그대로다: 동일 요청의 멱등 재전송(replay), 현재 lifetime 을 정확히
    // 명시한 교체(CAS) 제출, 그리고 같은 런의 legacy 무키 반복 제출(새 카드가 아니라 기존
    // 카드에 병합되는 채택 계약)은 통과한다 — 카드 대기 중이면 앞선 [R2]가 먼저 422를
    // 반환하고, 카드 답변·요청 종결 뒤의 교체·재발은 계속 201 이다.
    if (needsHumanAlert && humanAuthority && isOversight
      && !(await isExactOwnerHumanReplay(humanAuthority, effectiveSubmission))) {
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
          {
            code: "mission_owner_duplicate_human_submission",
            issueId: issue.id,
            missionId: humanAuthority.scope.missionId,
            pendingLifetimeId: current.pointer.lifetimeId,
            pendingRequestKey: current.pointer.requestKey,
            decision: effectiveSubmission.decision,
          },
        );
      }
      // [R4 2026-11-21] 스케줄 지평 게이트: 스케줄러가 주기적 런을 재생성하는 미션에서
      //   1회 실패 사이클만으로 사람 상정을 올리는 것을 차단한다 — 다음 예정 실행이 있고
      //   연속 실패 사이클이 2 미만이면 거부한다. 연속 실패는 미션을 낳은 워크플로의
      //   스케줄 런 시리즈(triggerSource='schedule'/scheduledSlotId)를 최신순으로 센다
      //   (사이클마다 새 미션이 생기므로 시리즈 전체가 '동일 미션 계열'이다).
      //   면제는 [R3]와 동일 판정을 그대로 쓴다 — 동일 재전송(replay)과 현재 lifetime 을
      //   명시한 CAS 교체는 새 상정이 아니므로 이 게이트를 통과한다.
      if (!namesCurrentLifetime && !legacyInPlaceRepeat) {
        const horizon = await readMissionScheduleHorizon(
          tx as unknown as Db, issue.companyId, humanAuthority.scope.missionId,
        );
        if (horizon && horizon.consecutiveFailures < 2 && horizon.nextScheduledRunAt) {
          throw unprocessable(
            "이 미션은 스케줄이 다음 실행을 자동 생성합니다 — 첫 실패 사이클의 사람 상정은 성급합니다. no_action_waiting 또는 재시도 계열(retry_source_issue/replan_mission/recover_artifact)을 우선하고, 연속 실패가 누적되면 그 근거와 함께 다시 상정하세요.",
            {
              code: "mission_owner_premature_human_submission",
              issueId: issue.id,
              missionId: humanAuthority.scope.missionId,
              workflowId: horizon.workflowId,
              consecutiveFailures: horizon.consecutiveFailures,
              nextScheduledRun: horizon.nextScheduledRunAt.toISOString(),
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
    const human = needsHumanAlert
      ? await recordOwnerHumanSubmission(humanAuthority!, effectiveSubmission)
      : null;
    const recorded = human?.recorded ?? await recordMissionOwnerDecision({
      db: tx,
      issue: { id: issue.id, companyId: issue.companyId, missionId: issue.missionId! },
      submission: effectiveSubmission,
      sourceIssueId,
      heartbeatRunId: input.actor.runId,
    });
    return { recorded, human, issue, sourceIssueOriginKind, submission, supersedeFallbackPending };
  });
  const { recorded, human, issue, sourceIssueOriginKind, submission, supersedeFallbackPending } = committed;
  if (human?.humanInserted && human.humanPayload) {
    publishHumanOperatorRequestEvent(issue.companyId, human.humanPayload);
  }
  let operatorDecisionId: string | undefined;
  if (human) {
    try {
      const card = await createMissionOwnerHumanInputDecisionCard(
        input.db,
        supersedeFallbackPending
          ? { ...human.humanInputCardSpec, allowSupersedeFallback: true }
          : human.humanInputCardSpec,
      );
      operatorDecisionId = card.decision.id;
    } catch (error) {
      throw new HttpError(500, "Operator decision card creation failed after the decision was committed. Resubmit the same decision — the ledger dedup returns the same event and the card is recreated by its idempotent request key.", {
        code: "mission_owner_human_input_card_failed",
        decisionEventId: recorded.eventId,
        lifetimeId: human.lifetimeId,
        requestKey: human.humanInputCardSpec.lifetimeId
          ? `moi2:${human.lifetimeId}` : `moi1:${recorded.eventId}`,
        resubmit: { ...recorded.submission, humanRequest: human.humanRequest },
        cause: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }
  if (
    submission.decision === "recover_artifact"
    && submission.recoveryTarget?.kind !== "tool_step"
    && sourceIssueOriginKind === "workflow_execution"
  ) {
    await completeUnblockActionWithSourceHandback(input.db, {
      unblockIssueId: issue.id,
      companyId: issue.companyId,
      actor: { agentId: input.actor.agentId },
      workflowSyncSource: "mission_owner_recovery",
    });
  }
  return human ? { ...recorded, lifetimeId: human.lifetimeId,
    humanRequest: human.humanRequest, operatorDecisionId } : recorded;
}
