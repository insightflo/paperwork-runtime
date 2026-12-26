// server/src/services/missions/owner-retry-transient-outage.ts
//
// [목적] 2026-12-21 장애(s2-5) 재발 방지: provider 429 등 무-reset transient 장애가 grace auto
//   retry 1회를 소진시킨 뒤, 감독의 already-applied 분기(retryWakeupRecorded)는 매 틱
//   `owner_action_decision_already_applied` 만 기록하고 이후 아무것도 하지 않았다. 이 모듈은 그
//   분기 안에서 (1) 증거(최근 실패가 transient provider 오류 + 기록된 dispatch 이후의 실패 +
//   live run/wake 부재 + 20분 경과)를 확인해 같은 native resume 을 새 generation 키로 재발사하고,
//   (2) generation 을 owner action·source 조합당 최대 N회로 한정하며, (3) bound 소진 + 마지막
//   실패도 transient 면 기존 dead-target 에스컬레이션으로 미션당 정확히 1장의 사람 결정 카드를
//   보증한다. 카드 claim 은 미션 스코프(episode key)라 여러 blocked step 이 같은 미션에 있어도
//   카드는 1장이다. quota circuit 이 열려 있으면 ensureDeadTargetHumanEscalation 이 기존대로
//   회사×provider outage 카드로 라우팅한다.
// [외부 연결] caller: supervision-owner-decision-phases.ts 의 retryWakeupRecorded 분기(gate:
//   autoDefaulted && !isProducerRework && dispatchOwnerDecisionWakeups && callback && assignee).
//   재사용: resolveOverloadFailureHandling(typed-code 우선 분류), claimSupervisionMarkerOnce/
//   recordRecoveryAction(멱등 마커), ensureDeadTargetHumanEscalation(카드 보증).
// [수정시 주의] generation 키는 baseIdempotencyKey + ":gen<n>" — exact-key 멱등(다른 마커와 충돌
//   없음). claim 은 dispatch 보다 먼저(두 틱/프로세스 이중 발사 금지). claim 됐지만 dispatch 되지
//   않은 generation 은 다음 틱에 같은 키로 재발사한다(세대 소모 없음) — 단 연속 거부가
//   OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT 를 넘기면 침묵을 끊기 위해 같은 미션 카드로
//   전환한다. 증거는 (1) 소스의 가장 최근 run(상태 불문)이 실패 계열이고, (2) 마지막 기록 dispatch
//   보다 나중의 transient 실패이며, (3) 20분 경과 + live run/wake 부재를 모두 만족해야 한다 — 새
//   세대와 카드 모두 동일하다. 카드 claim 은 escalation 이 카드를 못 만들었거나 던졌을 때 반드시
//   회수한다 — 아니면 미션이 다시 침묵한다. 결정 id(decisionCommentId) 는 항상 null 로 발사한다
//   — cap-override 감사 이중 기록 금지.
import { and, eq, inArray, sql } from "drizzle-orm";
import { agentWakeupRequests, operatorDecisions, workflowTransitionEvents, type Db } from "@paperwork/db";
import { logger } from "../../middleware/logger.js";
import { resolveOverloadFailureHandling } from "../heartbeat-overload-backoff.js";
import type { MissionOwnerDecisionRetrySourceIssueAppliedHandler } from "../missions.js";
import { ensureDeadTargetHumanEscalation } from "./mission-owner-dead-target-loop.js";
import type { MissionSupervisionHeartbeatRun } from "./mission-supervision-context.js";
import {
  DISPATCHED_RECOVERY_WAKEUP_STATUSES,
  claimSupervisionMarkerOnce,
  recordRecoveryAction,
} from "./supervision-support.js";
import { normalizeMissionOwnerDecisionWakeupDispatchResult, type MissionOwnerDecisionWakeupDispatchStatus } from "./supervision-types.js";

/** owner action·source 조합당 허용되는 추가 automatic retry(bound) 횟수. 각 세대는 자체 백오프 사다리를 가진다. */
export const OWNER_TRANSIENT_OUTAGE_GENERATION_LIMIT = 4;
/** 마지막 transient 실패 이후 다음 세대 재발사까지의 대기. */
export const OWNER_TRANSIENT_OUTAGE_RETRY_WAIT_MS = 20 * 60 * 1000;
/** [lead reading 3] 같은 세대의 dispatch 가 연속 거부될 때 카드를 올리기 전까지 허용하는 거부 횟수.
 *   거부된 세대는 매 tick 같은 키로 재발사된다(세대 소모 없음) — 이 횟수를 넘기면 재발사 루프가
 *   영원히 침묵할 수 없도록 미션 사람 카드로 전환한다. */
export const OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT = 6;
/** bound 소진 카드의 미션 스코프 claim 마커 이벤트. */
export const OWNER_TRANSIENT_OUTAGE_CARD_EVENT = "mission_owner_transient_outage_card";
/** 기존 dead-target 에스컬레이션에 넘기는 loopKey(claim 키 안정성 유지). */
export const OWNER_TRANSIENT_OUTAGE_ESCALATION_LOOP_KEY = "transient_provider_outage";

const MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE = "mission_owner_human_input";
const TERMINAL_CARD_STATUSES = ["resolved", "cancelled"] as const;

export function ownerRetryGenerationMarkerKey(baseIdempotencyKey: string, generation: number): string {
  return `${baseIdempotencyKey}:gen${generation}`;
}

export function ownerTransientOutageCardMarkerKey(missionId: string, episode: number): string {
  return `mission-owner-transient-outage-card:${missionId}:${episode}`;
}

/** [S2-5 release-pending 창] 소스 이슈가 in_progress 인데 (1) 실패 계열 run 이 존재하고(실행이 방금
 *   끝났다는 증거) (2) live run(queued/running)·queued wake 이 없으면, issue release promotion 이 아직
 *   착지하지 않은 창이다 — dead target 이 아니라 다음 틱에 정상 경로로 회귀한다. 이 창을 dead-target
 *   카드로 판정하면 긴 장애에서 세대마다 창이 반복되며 한 미션에 N장의 카드가 생긴다(s2-5 two-step
 *   사고). 실행 증거가 전혀 없는 in_progress(기존 not-applied 계약)는 이 창이 아니다. */
export function sourceIssueReleasePendingWindow(
  status: string,
  sourceRuns: ReadonlyArray<{ readonly status: string }>,
  hasQueuedWake: boolean,
): boolean {
  return status === "in_progress"
    && sourceRuns.some((run) => run.status === "failed" || run.status === "timed_out")
    && !sourceRuns.some((run) => run.status === "queued" || run.status === "running")
    && !hasQueuedWake;
}

/** [transient newest failure] 소스의 가장 최근 실패 run 이 transient provider 오류인지 — typed error
 *   code 우선권을 유지하는 resolveOverloadFailureHandling 하나로만 분류한다(실패 계열 run 이 없으면
 *   false). release-pending 창 판정이 비-transient 실패의 기존 dead-target 계약을 침범하지 않게 한다. */
export function newestFailureIsTransientProviderError(sourceRuns: ReadonlyArray<SupervisionSourceRun>): boolean {
  const newestFailure = [...sourceRuns]
    .filter((run) => run.status === "failed" || run.status === "timed_out")
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
  if (!newestFailure) return false;
  return resolveOverloadFailureHandling({ errorText: newestFailure.error, errorCode: newestFailure.errorCode }).isOverload;
}

/** 생산 dispatch 핸들러가 요구하는 입력 그대로(mission/owner action/source 이슈 전체 행) — 이 모듈은
 *   이를 채워 그대로 전달한다. generation 호출은 decision id 없이 발사한다(계약 그대로). */
export type OwnerTransientOutageDispatchInput = Parameters<MissionOwnerDecisionRetrySourceIssueAppliedHandler>[0];

/** 감독 문맥이 이미 가진 source run 스냅샷(mission-supervision-context heartbeatRunsByIssueId 와 동일 필드). */
export type SupervisionSourceRun = MissionSupervisionHeartbeatRun;

export type OwnerTransientOutagePhaseInput = {
  readonly db: Db;
  readonly mission: OwnerTransientOutageDispatchInput["mission"];
  readonly ownerActionIssue: OwnerTransientOutageDispatchInput["ownerActionIssue"];
  readonly sourceIssue: OwnerTransientOutageDispatchInput["sourceIssue"];
  readonly sourceLabel: string;
  readonly targetAgentId: string | null;
  readonly sourceRuns: ReadonlyArray<SupervisionSourceRun>;
  readonly sourceHasActiveHeartbeat: boolean;
  readonly sourceHasQueuedWake: boolean;
  /** retryWakeupRecorded 분기의 base 멱등 키(세대 0 dispatch 의 기록 근거). */
  readonly idempotencyKey: string;
  readonly now: Date;
  readonly dispatch: MissionOwnerDecisionRetrySourceIssueAppliedHandler | null;
  readonly escalationAnchorIssueIds: ReadonlyArray<{ readonly id: string; readonly status: string; readonly title: string | null; readonly identifier: string | null }>;
};

export type OwnerTransientOutagePhaseResult = { readonly handled: boolean; readonly findings: string[] };

type GenerationMarkerRow = { readonly idempotencyKey: string; readonly toStatus: string | null; readonly createdAt: Date; readonly payload: Record<string, unknown> | null };
type GenerationWakeRow = { readonly idempotencyKey: string; readonly requestedAt: Date };

async function loadGenerationState(db: Db, companyId: string, baseIdempotencyKey: string): Promise<{
  markers: Map<string, GenerationMarkerRow>;
  wakes: Map<string, GenerationWakeRow>;
  baseDispatchAt: Date | null;
}> {
  const genKeys = Array.from({ length: OWNER_TRANSIENT_OUTAGE_GENERATION_LIMIT },
    (_, index) => ownerRetryGenerationMarkerKey(baseIdempotencyKey, index + 1));
  const [markerRows, wakeRows, baseRows, baseWakes] = await Promise.all([
    db.select({ idempotencyKey: workflowTransitionEvents.idempotencyKey, toStatus: workflowTransitionEvents.toStatus,
      createdAt: workflowTransitionEvents.createdAt, payload: workflowTransitionEvents.payload })
      .from(workflowTransitionEvents)
      .where(and(eq(workflowTransitionEvents.companyId, companyId), inArray(workflowTransitionEvents.idempotencyKey, genKeys))),
    db.select({ idempotencyKey: agentWakeupRequests.idempotencyKey, requestedAt: agentWakeupRequests.requestedAt })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), inArray(agentWakeupRequests.idempotencyKey, genKeys))),
    db.select({ toStatus: workflowTransitionEvents.toStatus, createdAt: workflowTransitionEvents.createdAt })
      .from(workflowTransitionEvents)
      .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.idempotencyKey, baseIdempotencyKey))),
    db.select({ requestedAt: agentWakeupRequests.requestedAt })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, baseIdempotencyKey))),
  ]);
  const markers = new Map<string, GenerationMarkerRow>(markerRows
    .filter((row): row is typeof row & { idempotencyKey: string } => typeof row.idempotencyKey === "string")
    .map((row) => [row.idempotencyKey, row]));
  const wakes = new Map<string, GenerationWakeRow>(wakeRows
    .filter((row): row is typeof row & { idempotencyKey: string } => typeof row.idempotencyKey === "string")
    .map((row) => [row.idempotencyKey, row]));
  const baseTimes = [
    ...baseRows.map((row) => row.createdAt.getTime()),
    ...baseWakes.map((row) => row.requestedAt.getTime()),
  ];
  return {
    markers,
    wakes,
    baseDispatchAt: baseTimes.length > 0 ? new Date(Math.max(...baseTimes)) : null,
  };
}

function generationDispatched(state: { markers: Map<string, GenerationMarkerRow>; wakes: Map<string, GenerationWakeRow> },
  baseIdempotencyKey: string, generation: number): boolean {
  const marker = state.markers.get(ownerRetryGenerationMarkerKey(baseIdempotencyKey, generation));
  const wake = state.wakes.get(ownerRetryGenerationMarkerKey(baseIdempotencyKey, generation));
  return Boolean(wake) || (marker != null && marker.toStatus != null && DISPATCHED_RECOVERY_WAKEUP_STATUSES.has(marker.toStatus));
}

function generationDispatchAt(state: { markers: Map<string, GenerationMarkerRow>; wakes: Map<string, GenerationWakeRow> },
  baseIdempotencyKey: string, generation: number): Date | null {
  const marker = state.markers.get(ownerRetryGenerationMarkerKey(baseIdempotencyKey, generation));
  const wake = state.wakes.get(ownerRetryGenerationMarkerKey(baseIdempotencyKey, generation));
  const times = [marker?.createdAt.getTime(), wake?.requestedAt.getTime()].filter((value): value is number => typeof value === "number");
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

function generationRefusedAttempts(marker: { readonly payload: Record<string, unknown> | null } | undefined): number {
  const value = (marker?.payload as { refusedAttempts?: unknown } | null | undefined)?.refusedAttempts;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** [거부 카운터] 발사가 거부된 세대의 marker payload 에 refusedAttempts 를 1 올린다. 호출부가
 *   owner action 당 pg advisory lock 을 쥐고 있어 read-modify-write 경합은 직렬화된다. */
async function recordRefusedDispatchAttempt(db: Db, companyId: string, genKey: string): Promise<number> {
  const [marker] = await db.select({ payload: workflowTransitionEvents.payload })
    .from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.idempotencyKey, genKey)))
    .limit(1);
  const next = generationRefusedAttempts(marker) + 1;
  await db.update(workflowTransitionEvents)
    .set({ payload: { ...((marker?.payload as Record<string, unknown> | null) ?? {}), refusedAttempts: next } })
    .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.idempotencyKey, genKey)));
  return next;
}

async function dispatchGeneration(input: OwnerTransientOutagePhaseInput, genKey: string, generation: number): Promise<{ status: MissionOwnerDecisionWakeupDispatchStatus; failureFinding: string | null }> {
  let status: MissionOwnerDecisionWakeupDispatchStatus = "failed";
  let failureFinding: string | null = null;
  try {
    if (!input.dispatch || !input.targetAgentId) {
      status = "skipped_no_assignee";
    } else {
      const result = await input.dispatch({
        mission: input.mission,
        ownerActionIssue: input.ownerActionIssue,
        sourceIssue: input.sourceIssue,
        targetAgentId: input.targetAgentId,
        idempotencyKey: genKey,
        // 자동 세대는 항상 결정 id 없이 발사한다 — cap-override 감사 이중 기록 금지(brief §4).
        decisionCommentId: null,
      });
      status = normalizeMissionOwnerDecisionWakeupDispatchResult(result);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ err: error, missionId: input.mission.id, ownerActionIssueId: input.ownerActionIssue.id, generation },
      "transient outage generation dispatch callback failed");
    status = "failed";
    failureFinding = `owner_transient_outage_generation_dispatch_failed: generation=${generation} error=${message.slice(0, 160)}`;
  }
  await recordRecoveryAction({
    db: input.db,
    companyId: input.mission.companyId,
    missionId: input.mission.id,
    issueId: input.ownerActionIssue.id,
    sourceIssueId: input.sourceIssue.id,
    idempotencyKey: genKey,
    eventType: "mission_owner_retry_wakeup",
    decision: "retry_source_issue",
    resultStatus: status,
  });
  return { status, failureFinding };
}

async function countTerminalMissionHumanInputCards(db: Db, input: { companyId: string; missionId: string }): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` })
    .from(operatorDecisions)
    .where(and(
      eq(operatorDecisions.companyId, input.companyId),
      eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
      inArray(operatorDecisions.status, [...TERMINAL_CARD_STATUSES]),
      sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`,
    ));
  return row?.count ?? 0;
}

async function releaseTransientOutageCardClaim(db: Db, companyId: string, claimKey: string): Promise<void> {
  await db.delete(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.idempotencyKey, claimKey),
    eq(workflowTransitionEvents.eventType, OWNER_TRANSIENT_OUTAGE_CARD_EVENT),
  ));
}

/** bound 소진/거부 소진 카드의 트리거 — 카드 문안과 증거가 이유를 정확히 말하게 한다. */
type OwnerTransientOutageCardTrigger =
  | { readonly kind: "bound_exhausted"; readonly generationsUsed: number }
  | { readonly kind: "refused_dispatch"; readonly generation: number; readonly refusedAttempts: number };

function cardTriggerKoreanReason(trigger: OwnerTransientOutageCardTrigger): string {
  if (trigger.kind === "refused_dispatch") {
    return `모델 제공자(provider) 장애 이후 자동 재개 재시도 발사가 반복 거부되었습니다(거부 ${trigger.refusedAttempts}회). 장애가 끝난 뒤 나중에 다시 재시도하는 것이 일반적인 답입니다.`;
  }
  return `모델 제공자(provider)가 429 오류를 계속 반환해 자동 재시도(기본 1회+추가 ${trigger.generationsUsed}회)를 모두 시도했지만 실패했습니다. 장애가 끝난 뒤 나중에 다시 재시도하는 것이 일반적인 답입니다.`;
}

function cardTriggerEvidence(trigger: OwnerTransientOutageCardTrigger, ownerActionLabel: string, sourceLabel: string, lastErrorCode: string | null): string {
  const counts = trigger.kind === "refused_dispatch"
    ? `generation=${trigger.generation} refusedDispatches=${trigger.refusedAttempts}/${OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT}`
    : `transientGenerations=${trigger.generationsUsed}/${OWNER_TRANSIENT_OUTAGE_GENERATION_LIMIT}`;
  return `owner-action=${ownerActionLabel} source=${sourceLabel} trigger=${trigger.kind} ${counts} lastErrorCode=${lastErrorCode ?? "none"}`;
}

/** [bound 소진·거부 소진 카드] 미션 스코프 episode claim → 기존 dead-target 에스컬레이션. 카드가 만들어지지
 *   않거나(ensured:false) 호출이 던져지면 claim 을 회수해 다음 틱이 다시 시도하게 한다. */
async function ensureTransientOutageHumanCard(input: OwnerTransientOutagePhaseInput, trigger: OwnerTransientOutageCardTrigger,
  lastErrorCode: string | null): Promise<OwnerTransientOutagePhaseResult> {
  const { db, mission, ownerActionIssue, sourceIssue, sourceLabel } = input;
  const ownerActionLabel = ownerActionIssue.identifier ?? ownerActionIssue.id;
  const episode = await countTerminalMissionHumanInputCards(db, { companyId: mission.companyId, missionId: mission.id });
  const claimKey = ownerTransientOutageCardMarkerKey(mission.id, episode);
  const claimed = await claimSupervisionMarkerOnce({
    db,
    companyId: mission.companyId,
    missionId: mission.id,
    issueId: ownerActionIssue.id,
    idempotencyKey: claimKey,
    eventType: OWNER_TRANSIENT_OUTAGE_CARD_EVENT,
    payload: { kind: OWNER_TRANSIENT_OUTAGE_CARD_EVENT, sourceIssueId: sourceIssue.id, trigger: trigger.kind, episode,
      ...(trigger.kind === "refused_dispatch"
        ? { generation: trigger.generation, refusedAttempts: trigger.refusedAttempts }
        : { generation: trigger.generationsUsed }) },
  });
  if (!claimed) {
    return { handled: true, findings: [`owner_transient_outage_human_card_claim_held: owner_action=${ownerActionLabel} source=${sourceLabel} marker=${claimKey} — another owner action or process holds the mission card claim; no further dispatch`] };
  }
  try {
    const escalation = await ensureDeadTargetHumanEscalation(db, {
      companyId: mission.companyId,
      missionId: mission.id,
      ownerAgentId: mission.ownerAgentId,
      loopKey: OWNER_TRANSIENT_OUTAGE_ESCALATION_LOOP_KEY,
      anchors: input.escalationAnchorIssueIds,
      ownerActionIssueId: ownerActionIssue.id,
      sourceIssueId: sourceIssue.id,
      now: input.now,
      reason: cardTriggerKoreanReason(trigger),
      evidence: cardTriggerEvidence(trigger, ownerActionLabel, sourceLabel, lastErrorCode),
    });
    if (escalation.ensured) {
      return { handled: true, findings: [`owner_transient_outage_human_card_ensured: owner_action=${ownerActionLabel} source=${sourceLabel} trigger=${trigger.kind} card=${escalation.reason} — further automatic dispatch stops; a person decides retry/replan/cancel`] };
    }
    await releaseTransientOutageCardClaim(db, mission.companyId, claimKey);
    return { handled: true, findings: [`owner_transient_outage_human_card_released: owner_action=${ownerActionLabel} source=${sourceLabel} reason=${escalation.reason} — claim released so a later tick can retry the card`] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ err: error, missionId: mission.id, ownerActionIssueId: ownerActionIssue.id }, "transient outage human card escalation failed; releasing claim");
    try {
      await releaseTransientOutageCardClaim(db, mission.companyId, claimKey);
    } catch (releaseError) {
      logger.warn({ err: releaseError, missionId: mission.id }, "failed to release transient outage card claim");
    }
    return { handled: true, findings: [`owner_transient_outage_human_card_released: owner_action=${ownerActionLabel} source=${sourceLabel} reason=escalation-thrown:${message.slice(0, 160)} — claim released so a later tick can retry the card`] };
  }
}

/**
 * [already-applied 분기의 bounded transient-outage 재시도] 위 모듈 문서 참조.
 *   반환 null = 이 phase 가 할 일 없음(호출부가 기존 already_applied finding 유지).
 *   반환 {handled:true} = 세대 발사/재발사, 거부 소진 카드 또는 bound 소진 카드 경로를 수행.
 * 동작 규칙(lead review 3독):
 *   1) 증거는 '가장 최근 run'(상태 불문)이 실패/timed_out 일 때만 성립한다 — dispatch 이후 성공/취소된
 *      run 이 있으면 옛 실패가 재시도나 카드를 이끌지 못한다.
 *   2) 새 세대 발사와 bound 소진 카드는 모두 '마지막 기록 dispatch(세대 0 base 또는 세대 N)보다 나중에
 *      실패한 transient' 를要求한다 — dispatch 이전의 옛 실패는 다음 세대/카드의 근거가 아니다.
 *      단 claimed-but-not-dispatched 세대의 재발사는 이미 정당화된 세대를 완성하는 것이므로 이 창을
 *      요구하지 않는다(거부됐던 세대는 run 을 시작하지 않았으므로 새 실패가 생길 수 없다).
 *   3) 발사가 계속 거부되는 세대는 매 tick 같은 키로 재발사된다(세대 소모 없음). 연속 거부가
 *      OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT 를 넘기면 재발사 루프가 침묵으로 남지
 *      않도록 같은 미션 스코프 카드로 전환한다.
 */
export async function runOwnerRetryTransientOutagePhase(input: OwnerTransientOutagePhaseInput): Promise<OwnerTransientOutagePhaseResult | null> {
  const { db, mission, ownerActionIssue, sourceIssue, sourceLabel, sourceRuns, sourceHasActiveHeartbeat,
    sourceHasQueuedWake, idempotencyKey, now } = input;
  const ownerActionLabel = ownerActionIssue.identifier ?? ownerActionIssue.id;
  if (sourceHasActiveHeartbeat || sourceHasQueuedWake) return null;

  // [lead 2] 소스의 모든 run 중 가장 최근 run 이 실패 계열일 때만 진행한다. dispatch 이후 성공/취소된
  //   run 이 있으면 옛 실패가 근거가 될 수 없다 — 재시도도 카드도 내놓지 않는다.
  const newestRun = [...sourceRuns]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
  if (!newestRun) return null;
  if (newestRun.status !== "failed" && newestRun.status !== "timed_out") return null;
  // [classifier] transient 분류는 기존 resolveOverloadFailureHandling 하나로만 — typed error code
  //   우선권(fuse/strict-continuation 등 비재시도 typed code)을 그대로 유지한다(brief §5).
  const overload = resolveOverloadFailureHandling({ errorText: newestRun.error, errorCode: newestRun.errorCode });
  if (!overload.isOverload) return null;
  const failureAt = newestRun.finishedAt ?? newestRun.createdAt;
  if (now.getTime() - failureAt.getTime() < OWNER_TRANSIENT_OUTAGE_RETRY_WAIT_MS) return null;

  const state = await loadGenerationState(db, mission.companyId, idempotencyKey);
  let lastDispatchedGeneration = 0;
  for (let generation = 1; generation <= OWNER_TRANSIENT_OUTAGE_GENERATION_LIMIT; generation++) {
    if (generationDispatched(state, idempotencyKey, generation)) lastDispatchedGeneration = generation;
  }
  // [claimed-but-not-dispatched + lead 3] 이미 claim 된 세대가 발사 증거 없이 실패/거부 상태면 같은 세대
  //   키로 재발사한다 — 새 세대를 소모하지 않는다(brief §5). 연속 거부가 bound 를 넘으면 같은 미션
  //   카드로 전환해 침묵을 끊는다. live run/wake 는 위에서 이미 배제했다.
  for (let generation = 1; generation <= Math.min(lastDispatchedGeneration + 1, OWNER_TRANSIENT_OUTAGE_GENERATION_LIMIT); generation++) {
    const genKey = ownerRetryGenerationMarkerKey(idempotencyKey, generation);
    if (!state.markers.has(genKey) && !state.wakes.has(genKey)) continue;
    if (generationDispatched(state, idempotencyKey, generation)) continue;
    const refusedAttempts = generationRefusedAttempts(state.markers.get(genKey));
    if (refusedAttempts >= OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT) {
      return ensureTransientOutageHumanCard(input, { kind: "refused_dispatch", generation, refusedAttempts }, newestRun.errorCode);
    }
    const { status, failureFinding } = await dispatchGeneration(input, genKey, generation);
    const refused = DISPATCHED_RECOVERY_WAKEUP_STATUSES.has(status) ? null : await recordRefusedDispatchAttempt(db, mission.companyId, genKey);
    return { handled: true, findings: [
      ...(failureFinding ? [failureFinding] : []),
      `owner_transient_outage_generation_redispatched: owner_action=${ownerActionLabel} source=${sourceLabel} generation=${generation} status=${status}${refused != null ? ` refused=${refused}/${OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT}` : ""} — claimed generation re-fired without consuming another one`,
    ] };
  }

  // [lead 1 / advisor pointer 4] 증거 창: 마지막 실패는 마지막 기록 dispatch(세대 0 = base 마커/wake 또는
  //   세대 N)보다 나중이어야 한다. 이 창은 새 세대 발사와 bound 소진 카드 모두에 적용된다 — dispatch
  //   이전의 옛 실패는 세대 결과가 아니며, 마지막 세대가 아직 실패하지 않았으면 카드를 올리지 않는다.
  const dispatchAt = lastDispatchedGeneration === 0
    ? state.baseDispatchAt
    : generationDispatchAt(state, idempotencyKey, lastDispatchedGeneration);
  if (!dispatchAt || newestRun.createdAt.getTime() <= dispatchAt.getTime()) return null;

  if (lastDispatchedGeneration >= OWNER_TRANSIENT_OUTAGE_GENERATION_LIMIT) {
    return ensureTransientOutageHumanCard(input, { kind: "bound_exhausted", generationsUsed: lastDispatchedGeneration }, newestRun.errorCode);
  }

  const generation = lastDispatchedGeneration + 1;
  const genKey = ownerRetryGenerationMarkerKey(idempotencyKey, generation);
  // [claim-then-dispatch] 두 틱/두 프로세스가 같은 세대를 발사하지 못하게 claim 이 먼저다.
  const claimed = await claimSupervisionMarkerOnce({
    db,
    companyId: mission.companyId,
    missionId: mission.id,
    issueId: ownerActionIssue.id,
    idempotencyKey: genKey,
    eventType: "mission_owner_retry_wakeup",
    payload: { kind: "mission_owner_retry_wakeup", generation, sourceIssueId: sourceIssue.id },
  });
  if (!claimed) {
    return { handled: true, findings: [`owner_transient_outage_generation_claim_race: owner_action=${ownerActionLabel} source=${sourceLabel} generation=${generation} — another tick claimed this generation; it will dispatch or be re-fired next tick`] };
  }
  const { status, failureFinding } = await dispatchGeneration(input, genKey, generation);
  const refused = DISPATCHED_RECOVERY_WAKEUP_STATUSES.has(status) ? null : await recordRefusedDispatchAttempt(db, mission.companyId, genKey);
  return { handled: true, findings: [
    ...(failureFinding ? [failureFinding] : []),
    `owner_transient_outage_generation_dispatched: owner_action=${ownerActionLabel} source=${sourceLabel} generation=${generation}/${OWNER_TRANSIENT_OUTAGE_GENERATION_LIMIT} status=${status}${refused != null ? ` refused=${refused}/${OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT}` : ""} lastErrorCode=${newestRun.errorCode ?? "none"}`,
  ] };
}
