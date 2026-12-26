// server/src/services/missions/mission-owner-dead-target-loop.ts
//
// [목적] "죽은 대상(dead target) 향한 owner retry 무한 no-op 순환" 방지 유틸. 2026-10-18 라이브
//   사고(mission ff703920, 17h+ 교착)에서 종결(done) 소스를 가리키는 retry_source_issue — owner 결정과
//   grace auto-default 모두 — 가 매 감시 틱마다 not_applied 로 거부되고, tool recovery 카드의
//   no_op(target_missing) 대기도 같이 순환했다. 이 모듈은 그 순환을 구조화 마커로 세어 차단하고
//   사람 결정 카드로 1회 에스컬레이션한다.
//   구성: (1) not_applied 마커 기록/집계(workflowTransitionEvents, 자연어 파싱 금지 원칙 준수),
//         (2) 죽은 대상 조합별 claim-once 에스컬레이션 이벤트 + system 발신 사람 결정 카드 보증.
// [외부 연결] caller: services/missions/supervision.ts(grace default 선택기, retry 적용 단계,
//   tool recovery no_op 처리). 카드 생성: mission-owner-human-input-card.ts(moi1:{eventId} 멱등).
// [수정시 주의] 마커/claim 키는 (company, owner-action, 결정종류, 대상) 조합으로만 구성 — 특정
//   이슈 하드코딩 금지. 살아있는 대상 재시도·owner 수동 결정 자유·감시 주기는 이 모듈이 바꾸지 않는다.
import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { issues, workflowTransitionEvents, type Db } from "@paperwork/db";
import { createMissionOwnerHumanInputDecisionCard } from "./mission-owner-human-input-card.js";
import { ensureProviderQuotaOutageCard, resolveDeadTargetCardContext } from "./dead-target-card-context.js";
import {
  hasNewerActiveMissionWorkflowRun,
  isDeadTargetSupersededByActiveRun,
} from "./dead-target-superseded-run-guard.js";
import { hasEnoughActionableOptions } from "./terminal-recovery-card-options.js";
import { findDeadTargetClaimCard, findNewDeadTargetGenerationAfter } from "./dead-target-run-lookup.js";
import { hasLiveSourceHeartbeatRun } from "./dead-target-source-state.js";
import { runWithRecoveryPostCommitScope } from "../recovery/recovery-post-commit.js";
import { canEmitSystemBackstopCard, preBackstopScopeKey } from "./dead-target-owner-liveness.js";

export { hasNewerActiveMissionWorkflowRun };

/** [S2-5 rework 1] 종결 카드 재개약용 호출자 실패 근거의 해시 — findNewDeadTargetGenerationAfter
 *  근거와 같은 성격(결정적, 동일 근거면 같은 세대키)으로 만든다. */
function hashNewFailureEvidence(evidence: { id: string; observedAt: Date }): string {
  return createHash("sha256").update(`${evidence.id}:${evidence.observedAt.toISOString()}`).digest("hex").slice(0, 16);
}

export const OWNER_DECISION_NOT_APPLIED_EVENT = "mission_owner_decision_not_applied";
export const OWNER_DEAD_TARGET_ESCALATION_EVENT = "mission_owner_dead_target_escalation";
export const OWNER_DEAD_TARGET_ESCALATION_LAYER = "mission_owner_recovery";
/** 같은 (owner-action, 결정종류, 대상) 조합이 이 횟수만큼 거부되면 재적용을 억제하고 사람 에스컬레이션으로 전환한다. */
export const DEAD_TARGET_RETRY_BREAKER_THRESHOLD = 3;
export type OwnerDecisionNotAppliedReasonCode =
  | "source_unresolvable" | "source_missing" | "source_other_mission" | "source_hidden"
  | "source_terminal" | "source_not_retryable" | "tool_target_missing";

function notAppliedCorrelationId(ownerActionIssueId: string, decision: string, sourceIssueId: string, decisionEventId: string): string {
  return `not-applied:${ownerActionIssueId}:${decision}:${sourceIssueId}:${decisionEventId}`;
}

/** 같은 조합의 구조적 거부(not_applied)를 1틱 1마커로 영속화한다. 자연어 코멘트는 근거로 쓰지 않는다. */
export async function recordOwnerDecisionNotApplied(db: Db, input: {
  readonly companyId: string;
  readonly missionId: string;
  readonly ownerActionIssueId: string;
  readonly decision: string;
  readonly sourceIssueId: string;
  /** 결정 이벤트 식별자. owner 재결정(새 eventId)은 카운트를 초기화해 수동 결정 자유를 보존한다. grace default 등 무기록 결정은 "auto". */
  readonly decisionEventId: string;
  readonly reason: string;
  readonly reasonCode: OwnerDecisionNotAppliedReasonCode;
  readonly occurredAt: Date;
}): Promise<void> {
  await db.insert(workflowTransitionEvents).values({
    companyId: input.companyId,
    missionId: input.missionId,
    issueId: input.ownerActionIssueId,
    eventType: OWNER_DECISION_NOT_APPLIED_EVENT,
    layer: OWNER_DEAD_TARGET_ESCALATION_LAYER,
    toStatus: "not_applied",
    decision: input.decision,
    reason: input.reason.slice(0, 1_000),
    reasonCode: input.reasonCode,
    correlationId: notAppliedCorrelationId(input.ownerActionIssueId, input.decision, input.sourceIssueId, input.decisionEventId),
    idempotencyKey: [
      OWNER_DECISION_NOT_APPLIED_EVENT,
      input.ownerActionIssueId,
      input.decision,
      input.sourceIssueId,
      input.decisionEventId,
      input.occurredAt.toISOString(),
    ].join(":"),
    payload: {
      kind: OWNER_DECISION_NOT_APPLIED_EVENT,
      ownerActionIssueId: input.ownerActionIssueId,
      sourceIssueId: input.sourceIssueId,
      decisionEventId: input.decisionEventId,
      reasonCode: input.reasonCode,
    },
  }).onConflictDoNothing();
}

/** 같은 조합의 누적 not_applied 횟수. 회로 차단기 판정 근거. */
export async function countOwnerDecisionNotApplied(db: Db, input: {
  readonly companyId: string;
  readonly ownerActionIssueId: string;
  readonly decision: string;
  readonly sourceIssueId: string;
  readonly decisionEventId: string;
}): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(workflowTransitionEvents)
    .where(and(
      eq(workflowTransitionEvents.companyId, input.companyId),
      eq(workflowTransitionEvents.eventType, OWNER_DECISION_NOT_APPLIED_EVENT),
      eq(workflowTransitionEvents.correlationId, notAppliedCorrelationId(
        input.ownerActionIssueId,
        input.decision,
        input.sourceIssueId,
        input.decisionEventId,
      )),
    ));
  return row?.count ?? 0;
}

/**
 * [죽은 대상 에스컬레이션 카드 1회 보증] 조합별 claim-once 이벤트(mission_owner_dead_target_escalation)를
 *   쌓고 그 eventId 로 system 발신 사람 결정 카드(moi1:{eventId})를 만든다. 이미 claim 됐으면 기존
 *   eventId 로 카드만 재보증(requestKey 멱등 replay). 앵커 이슈가 모두 종결이면 카드를 만들지 않는다
 *   (#390 terminal-anchor sweep 정책 — 종결 앵커 카드는 즉시 스윕되므로).
 */
export async function ensureDeadTargetHumanEscalation(db: Db, input: {
  readonly companyId: string;
  readonly missionId: string;
  readonly ownerAgentId: string | null;
  /** 순환 식별자 — 예: "retry_source_issue", "tool_recovery_target_missing". 같은 순환은 1회만 카드를 만든다. */
  readonly loopKey: string;
  /** 카드 앵커 후보(앞에서부터 첫 비종결 이슈 사용). owner-action 종결(자동 정리) 시 oversight 로 대체된다. */
  readonly anchors: ReadonlyArray<{ id: string; status: string; title: string | null; identifier: string | null }>;
  readonly ownerActionIssueId: string;
  readonly sourceIssueId: string | null;
  readonly workflowRunId?: string | null;
  readonly failureObservedAt?: Date | null;
  /** [S2-5 rework 1] 종결 카드 재개약 근거: claimed 카드가 종결됐고 findNewDeadTargetGenerationAfter
 *    근거(terminal run·not_applied)가 비어 있을 때, 이 관측이 종결 시각보다 나중이면 :after: 세대를
 *    이 근거로 연다. null(기본)이면 기존 동작 그대로 — 다른 호출자는 영향 없다. live 경로의 native
 *    workflow run 은 running 을 유지해 failed row 가 없으므로, 모듈이 마지막 transient 실패
 *    run(id·관측 시각)을 넘긴다. 종결 이후의 실패만 인정한다. */
  readonly newFailureEvidence?: { id: string; observedAt: Date } | null;
  readonly now?: Date;
  readonly reason: string;
  readonly evidence: string;
}): Promise<{ ensured: boolean; reason: string }> {
  const anchor = input.anchors.find((candidate) => candidate.status !== "done" && candidate.status !== "cancelled") ?? null;
  if (!anchor) return { ensured: false, reason: "no-open-anchor-issue" };
  if (!input.ownerAgentId) return { ensured: false, reason: "owner-agent-missing" };
  const ownerAgentId = input.ownerAgentId;
  const [ownerAction] = await db
    .select({ originId: issues.originId })
    .from(issues)
    .where(and(eq(issues.id, input.ownerActionIssueId), eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId)))
    .limit(1);
  const sourceCandidates = input.sourceIssueId
    ? [...new Set([input.sourceIssueId, ownerAction?.originId].filter((id): id is string => Boolean(id)))]
    : [];
  const missionScopedSourceIds = new Set(sourceCandidates.length > 0
    ? (await db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId), inArray(issues.id, sourceCandidates),
    ))).map((row) => row.id)
    : []);
  const cardSourceIssueId = sourceCandidates.find((id) => missionScopedSourceIds.has(id)) ?? null;
  // [DEAD-TARGET-LIVE-PROGRESS-1 2026-12-22] retry_source_issue 순환만: 같은 미션 소스에 살아있는
  //   heartbeat run(queued/최근 갱신 running)이 있으면 이번 틱은 카드를 연기한다(영구 억제 아님 —
  //   run 이 실패로 끝나면 다음 틱에 발행). 미션 전체 liveness 는 쓰지 않는다(무관한 실행 금지).
  if (input.loopKey === "retry_source_issue" && await hasLiveSourceHeartbeatRun(db, {
    companyId: input.companyId, sourceIssueIds: [...missionScopedSourceIds], now: input.now,
  })) return { ensured: false, reason: "source-run-active" };
  const baseClaimKey = [
    OWNER_DEAD_TARGET_ESCALATION_EVENT,
    input.ownerActionIssueId,
    input.loopKey,
    input.sourceIssueId ?? "none",
  ].join(":");
  const escalationEvent = (idempotencyKey: string) => ({
    companyId: input.companyId,
    missionId: input.missionId,
    issueId: input.ownerActionIssueId,
    eventType: OWNER_DEAD_TARGET_ESCALATION_EVENT,
    layer: OWNER_DEAD_TARGET_ESCALATION_LAYER,
    toStatus: "escalated",
    decision: "escalate",
    reason: input.reason.slice(0, 1_000),
    reasonCode: OWNER_DEAD_TARGET_ESCALATION_EVENT,
    correlationId: input.ownerActionIssueId,
    idempotencyKey,
    payload: {
      kind: OWNER_DEAD_TARGET_ESCALATION_EVENT,
      ownerActionIssueId: input.ownerActionIssueId,
      anchorIssueId: anchor.id,
      sourceIssueId: cardSourceIssueId,
      loopKey: input.loopKey,
    },
  });
  // 실행 선택지가 2개 미만(대체 실행 진행 등)이면 새 에스컬레이션 이벤트·카드를 만들지 않는다.
  //   기존 카드 멱등 재확인은 pending 카드에만 유지 — resolved/cancelled 카드는 "존재"로 세지 않는다.
  const cardContext = await resolveDeadTargetCardContext(db, {
    companyId: input.companyId,
    missionId: input.missionId,
    loopKey: input.loopKey,
    ownerActionIssueId: input.ownerActionIssueId,
    anchorId: anchor.id,
    sourceIssueId: cardSourceIssueId,
    workflowRunId: input.workflowRunId ?? null,
    now: input.now,
    reason: input.reason,
    evidence: input.evidence,
  });
  if (cardContext.providerQuotaCircuit) {
    return ensureProviderQuotaOutageCard(db, {
      companyId: input.companyId, missionId: input.missionId, ownerActionIssueId: input.ownerActionIssueId,
      ownerAgentId, circuit: cardContext.providerQuotaCircuit,
    });
  }
  if (!hasEnoughActionableOptions(cardContext.structuredOptions)) {
    const existing = await findDeadTargetClaimCard(db, input.companyId, baseClaimKey);
    if (existing?.cardId && existing.cardStatus === "pending") {
      return { ensured: true, reason: "card-exists" };
    }
    return { ensured: false, reason: "insufficient-actionable-options" };
  }
  if (input.loopKey !== "stale_native_run" && await isDeadTargetSupersededByActiveRun(db, {
    companyId: input.companyId,
    missionId: input.missionId,
    ownerActionIssueId: input.ownerActionIssueId,
    sourceIssueId: cardSourceIssueId,
    cardContextWorkflowRunId: cardContext.directRunBound ? cardContext.workflowRunId : null,
  })) {
    return { ensured: false, reason: "superseded-by-newer-active-run" };
  }
  const preScopeKey = input.failureObservedAt
    ? preBackstopScopeKey(baseClaimKey, input.workflowRunId ?? null, input.failureObservedAt)
    : null;
  const gate = await canEmitSystemBackstopCard(db, {
    companyId: input.companyId,
    missionId: input.missionId,
    ownerAgentId,
    anchorIssueIds: [input.ownerActionIssueId, input.sourceIssueId].filter((id): id is string => Boolean(id)),
    now: input.now,
    preBackstopFailureObservedAt: input.failureObservedAt ?? null,
    preBackstopScopeKey: preScopeKey,
  });
  if (!gate.allow) return { ensured: false, reason: gate.reason === "owner_card_pending" ? "owner-card-pending" : gate.reason === "owner_turn_pending_after_cancel" ? "owner-turn-pending-after-cancel" : gate.reason === "owner_turn_pending_before_backstop" ? "owner-turn-pending-before-backstop" : "owner-run-active" };
  let claimed = await db
    .insert(workflowTransitionEvents)
    .values(escalationEvent(baseClaimKey))
    .onConflictDoNothing()
    .returning({ id: workflowTransitionEvents.id });
  if (claimed.length === 0) {
    // 이미 같은 순환을 에스컬레이션 했다 — pending 카드가 있으면 재생성하지 않는다
    //   (create replay 는 requestHash 까지 동일해야 하므로, 틱마다 달라지는 진단 텍스트로 충돌하지 않게
    //   카드 존재만 확인한다). 카드가 없으면(브리지 없던 배포 등) 기존 eventId 로 다시 만든다.
    const existing = await findDeadTargetClaimCard(db, input.companyId, baseClaimKey);
    if (!existing) return { ensured: false, reason: "claim-race" };
    if (!existing.cardId) {
      claimed = [{ id: existing.eventId }];
    } else if (existing.cardStatus === "pending") {
      return { ensured: true, reason: "card-exists" };
    } else {
      // 카드가 resolved/cancelled 로 종결됐다 — 그 종결 이후의 새 실패 신호(terminal run, not_applied
      //   마커, 또는 호출자의 newFailureEvidence)가 있을 때만 `:after:` 세대키로 새 에스컬레이션·
      //   카드를 연다. newFailureEvidence 는 종결 시각보다 나중에 관측된 실패만 인정한다.
      const cutoffAt = existing.cardResolvedAt ?? existing.eventCreatedAt;
      const genHash = (await findNewDeadTargetGenerationAfter(db, {
        companyId: input.companyId,
        missionId: input.missionId,
        ownerActionIssueId: input.ownerActionIssueId,
        cutoffAt,
      })) ?? (input.newFailureEvidence && input.newFailureEvidence.observedAt.getTime() > cutoffAt.getTime()
        ? hashNewFailureEvidence(input.newFailureEvidence)
        : null);
      if (!genHash) return { ensured: false, reason: "card-already-resolved" };
      const reclaimed = await db
        .insert(workflowTransitionEvents)
        .values(escalationEvent(`${baseClaimKey}:after:${genHash}`))
        .onConflictDoNothing()
        .returning({ id: workflowTransitionEvents.id });
      if (reclaimed.length === 0) {
        // 동시 틱이 같은 세대를 먼저 claim 했다 — 최신 세대 이벤트와 카드 상태를 다시 확인한다.
        const latest = await findDeadTargetClaimCard(db, input.companyId, baseClaimKey);
        if (latest?.cardStatus === "pending") return { ensured: true, reason: "card-exists" };
        if (!latest || latest.cardId) return { ensured: false, reason: "claim-race" };
        claimed = [{ id: latest.eventId }];
      } else {
        claimed = reclaimed;
      }
    }
  }
  try {
    await runWithRecoveryPostCommitScope(db, () => createMissionOwnerHumanInputDecisionCard(db, {
      companyId: input.companyId,
      missionId: input.missionId,
      decisionEventId: claimed[0]!.id,
      decision: "escalate",
      ownerActionIssueId: anchor.id,
      ownerActionIssueStatus: anchor.status,
      requestedByAgentId: ownerAgentId,
      actorType: "system",
      reason: cardContext.cardReason,
      nextAction: cardContext.cardNextAction,
      evidence: cardContext.cardEvidence,
      issueTitle: anchor.title,
      issueIdentifier: anchor.identifier,
      sourceIssueId: cardContext.effectiveSourceIssueId,
      workflowRunId: cardContext.workflowRunId,
      resumeEligible: cardContext.resumeEligible,
      structuredOptions: cardContext.structuredOptions,
      recommendedOptionId: cardContext.recommendedOptionId,
      recommendationReason: cardContext.recommendationReason,
      prerequisiteNotice: cardContext.prerequisiteNotice,
    }));
    return { ensured: true, reason: "card-created" };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { ensured: false, reason: `card-create-failed: ${message.slice(0, 200)}` };
  }
}
