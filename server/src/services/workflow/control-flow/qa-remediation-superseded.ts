// server/src/services/workflow/control-flow/qa-remediation-superseded.ts
//
// [purpose] STUCK-RESERVATION-AND-RUNTIME Stage 1a — 발행 권한(dispatch authority)이 예약 이후
//   소진(consumed) resume 사슬로 앞선 pending qa-remediation preparation 을 SUPERSEDED 로
//   판정하는 단일 fail-closed 판정기. 사고 A(run 1c4ab7db): reservation cd9d6c8e 는 권한 버전 2에서
//   준비됐고, 생산자 세대 불일치로 영원히 증명 불가능한 채로 남았으며, operator resume 이 런을
//   버전 3으로 옮긴 뒤에는 rerun/cancel/mission-cancel 전부가 이 dead 예약에 영구 붙잡혔다.
//
// [authority] 내구 구조 레코드만 읽는다(규칙 7/8): workflow_runs.dispatch_authority_version,
//   workflow_recovery_authorities 소진 사슬, heartbeat_runs 종료·정산 상태, agent_wakeup_requests
//   refire 키와 상태, workflow_transition_events 완료/표지 행, 예약 파일 현재 bytes.
//   조건 1-5 는 전부 평가 시점의 DB/파일 상태에서 재유도되며, 하나라도 입증 안 되면 pending 유지.
//
// [sticky marker] 최초 판정 시 admission 잠금 트랜잭션 안에서
//   idempotency_key = `qa_remediation_superseded:<preparationId>` 전이 이벤트를 onConflictDoNothing
//   로 남긴다(스키마 변경 없음). 표지가 있으면 그것이 최종 답이고 조건 2-5 는 재평가하지 않는다.
//   표지는 이벤트 타입+키+회사+런을 함께 매칭해서 읽는다(부분 일치 금지). inventoryForRun 의
//   relevant 목록에는 이 이벤트 타입을 추가하지 않는다(재고 서명 불변 유지).
//
// [write authority] 표지 쓰기는 잠금을 잡은 admission 호출이 명시적 플래그로만 승인한다
//   (round 4: 트랜잭션 여부 추론 금지). 잠금 밖 호출(inventoryForRun 의 사전 판독,
//   heartbeat-pause-invalidation 의 revocation 판독)은 조건만 평가하고 표지를 쓰지 않는다.
//   조건 1-5 판정 전부 plain SELECT 만 쓴다(heartbeat/wakeup 행에 FOR UPDATE 금지).

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, workflowRecoveryAuthorities, workflowRuns,
  workflowStepRuns, workflowTransitionEvents, type Db } from "@paperwork/db";
import { logger } from "../../../middleware/logger.js";
import { QA_REMEDIATION_COMPLETION_EVENT_TYPE, legacyQaRemediationRefireWakeKey } from "./qa-remediation-completion.js";
import { qaRemediationCompletionKey, qaRemediationRefireV2WakeKey } from "./qa-remediation-completion-evidence.js";
import { QA_REMEDIATION_PREPARATION_EVENT_TYPE, type QaRemediationPreparation } from "./qa-remediation-preparation-contract.js";

/** 표지 전이 이벤트 타입. relevant 재고 목록에는 추가하지 않는다(서명 불변). */
export const QA_REMEDIATION_SUPERSEDED_EVENT_TYPE = "qa_remediation_superseded";
/** 표지 멱등 키 — preparationId 에 정확히 묶인다. */
export const qaRemediationSupersededMarkerKey = (preparationId: string): string =>
  `qa_remediation_superseded:${preparationId}`;

const TERMINAL_HEARTBEAT_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out"]);
/** refire wake 가 살아있다고 보는 상태(queued/claimed/deferred_issue_execution). */
const LIVE_WAKEUP_STATUSES = ["queued", "claimed", "deferred_issue_execution"] as const;

type MarkerDb = Pick<Db, "select">;
type EvaluateDb = Pick<Db, "select" | "insert">;

/**
 * 표지 행 읽기 — company, run, event type, idempotency key 를 함께 매칭한다.
 * 표지가 있으면 그것만으로 최종 답이다(조건 2-5 미재평가). 행 자체(작성 시각 포함)가 필요한
 * 1b settled-history 판정은 아래 row 변형을 쓴다.
 */
export async function readQaRemediationSupersededMarkerRow(db: MarkerDb,
  preparation: QaRemediationPreparation): Promise<{ id: string; createdAt: Date } | null> {
  const rows = await db.select({ id: workflowTransitionEvents.id, createdAt: workflowTransitionEvents.createdAt })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, preparation.companyId),
      eq(workflowTransitionEvents.workflowRunId, preparation.workflowRunId),
      eq(workflowTransitionEvents.eventType, QA_REMEDIATION_SUPERSEDED_EVENT_TYPE),
      eq(workflowTransitionEvents.idempotencyKey, qaRemediationSupersededMarkerKey(preparation.preparationId)),
    )).limit(1);
  return rows[0] ?? null;
}

export async function readQaRemediationSupersededMarker(db: MarkerDb, preparation: QaRemediationPreparation): Promise<boolean> {
  return (await readQaRemediationSupersededMarkerRow(db, preparation)) !== null;
}

/**
 * 조건 1 — 런의 현재 발행 권한 버전이 예약 버전보다 크다(같으면 known limit: operator resume
 * 이 버전을 옮길 때까지 그대로 held). 스코프 불일치(회사/미션)는 판정 불능이므로 superseded 아님.
 */
async function authorityAdvanced(db: MarkerDb, preparation: QaRemediationPreparation): Promise<number | null> {
  const [run] = await db.select({ companyId: workflowRuns.companyId, missionId: workflowRuns.missionId,
    dispatchAuthorityVersion: workflowRuns.dispatchAuthorityVersion })
    .from(workflowRuns).where(and(
      eq(workflowRuns.id, preparation.workflowRunId), eq(workflowRuns.companyId, preparation.companyId),
    )).limit(1);
  if (!run || run.companyId !== preparation.companyId || run.missionId !== preparation.missionId
    || !Number.isSafeInteger(run.dispatchAuthorityVersion)) return null;
  if (run.dispatchAuthorityVersion <= preparation.dispatchAuthorityVersion) return null;
  return run.dispatchAuthorityVersion;
}

/**
 * 조건 2 — 이 회사/런에, 예약 버전→현재 버전의 모든 단일 버전 단계마다 정확히 하나의 consumed
 * authority 행이 존재한다(빈 구멍 없음, replacement run 없음). 다중 버전 행·중복·replacement 표지는
 * 판정 불능 → superseded 아님(replacement 경로는 기존 superseded_by_replacement 가 담당).
 */
async function authorityChainConsumed(db: MarkerDb, preparation: QaRemediationPreparation,
  currentVersion: number): Promise<boolean> {
  const rows = await db.select().from(workflowRecoveryAuthorities).where(and(
    eq(workflowRecoveryAuthorities.companyId, preparation.companyId),
    eq(workflowRecoveryAuthorities.workflowRunId, preparation.workflowRunId),
  ));
  if (rows.some(row => row.replacementRunId !== null)) return false;
  for (const row of rows) {
    const from = row.targetAuthorityVersion, to = row.resultingAuthorityVersion;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return false;
    if (to > currentVersion) return false; // 런 버전을 넘어선 행 — 상태 불일치, 판정 불능
    if (to > preparation.dispatchAuthorityVersion) {
      // 예약 이후 창을 건드는 행은 반드시 단일 버전 단계여야 하고 예약 버전부터 시작해야 한다.
      if (to !== from + 1 || from < preparation.dispatchAuthorityVersion) return false;
    }
  }
  for (let version = preparation.dispatchAuthorityVersion; version < currentVersion; version += 1) {
    const steps = rows.filter(row => row.targetAuthorityVersion === version && row.resultingAuthorityVersion === version + 1);
    if (steps.length !== 1) return false;
    if (steps[0]!.status !== "consumed" || steps[0]!.consumedAt === null) return false;
  }
  return true;
}

/**
 * 조건 3 — 예약된 생산자/QA 스텝(또는 그 이슈)에 묶인 heartbeat run 중, 예약 세대보다 크지 않은
 * 세대의 run 은 전부 종료·정산 상태여야 한다(queued/running/미정산 하나라도 있으면 held).
 * 세대가 예약보다 큰 run(새 사이클)은 이 예약의 잔여가 아니므로 판정에서 제외한다.
 * 같은 맥락으로 이 예약의 refire 키(v2 + legacy)를 가진 queued/claimed/deferred wake 가
 * 하나라도 있으면 held — refire 가 아직 살아있으면 예약은 여전히 다음 사이클을 기다린다.
 */
async function reservedAttemptsQuiesced(db: MarkerDb, preparation: QaRemediationPreparation): Promise<boolean> {
  const attempts = [preparation.producer, ...preparation.verdicts.map(verdict => verdict.qa)];
  for (const attempt of attempts) {
    const runs = await db.select({ status: heartbeatRuns.status, finalizationVersion: heartbeatRuns.finalizationVersion,
      settledAt: heartbeatRuns.settledAt, workflowExecutionGeneration: heartbeatRuns.workflowExecutionGeneration })
      .from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, preparation.companyId),
        or(eq(heartbeatRuns.workflowStepRunId, attempt.stepRunId), eq(heartbeatRuns.issueId, attempt.issueId)),
      ));
    for (const run of runs) {
      if (run.workflowExecutionGeneration !== null && run.workflowExecutionGeneration > attempt.executionGeneration) continue;
      if (!TERMINAL_HEARTBEAT_STATUSES.has(run.status)) return false;
      if (run.finalizationVersion === 1 && run.settledAt === null) return false;
    }
  }
  const refireKeys = [
    ...preparation.verdicts.map(verdict => qaRemediationRefireV2WakeKey(preparation, verdict.qa.stepRunId, verdict.eventId)),
    ...preparation.verdicts.map(verdict => legacyQaRemediationRefireWakeKey(preparation.workflowRunId, verdict.qa.stepRunId)),
  ];
  const liveWakes = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, preparation.companyId),
    inArray(agentWakeupRequests.idempotencyKey, refireKeys),
    inArray(agentWakeupRequests.status, [...LIVE_WAKEUP_STATUSES]),
  )).limit(1);
  return liveWakes.length === 0;
}

/**
 * 조건 4 — 이 예약의 완료 이벤트가 없다(있으면 기존 completion 경로가 담당한다).
 */
async function hasNoCompletionEvent(db: MarkerDb, preparation: QaRemediationPreparation): Promise<boolean> {
  const rows = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, preparation.companyId),
    eq(workflowTransitionEvents.workflowRunId, preparation.workflowRunId),
    eq(workflowTransitionEvents.eventType, QA_REMEDIATION_COMPLETION_EVENT_TYPE),
    eq(workflowTransitionEvents.idempotencyKey, qaRemediationCompletionKey(preparation)),
  )).limit(1);
  return rows.length === 0;
}

/**
 * 조건 5(반쯤 발행 방지) — 예약된 파일이 현재 after bytes 그 자체면(before≠after인 경우) 이미
 * 발행이 진행된 것이므로 held. 읽을 수 없는 파일(삭제 등)도 held. 발행 여부 판정은 오직
 * bytes hash 대비 — before 상태 그대로면 통과.
 */
async function noReservedFileHalfPublished(preparation: QaRemediationPreparation): Promise<boolean> {
  for (const file of preparation.files) {
    let bytes: Buffer;
    try { bytes = await readFile(file.path); } catch { return false; }
    const current = createHash("sha256").update(bytes).digest("hex");
    if (current === file.afterSha256 && file.beforeSha256 !== file.afterSha256) return false;
  }
  return true;
}

/** 조건 1-5 전부(평가 순서: 싼 DB 조건 → 파일 조건). 하나라도 실패하면 pending 유지. */
async function evaluateSupersedeConditions(db: MarkerDb, preparation: QaRemediationPreparation): Promise<number | null> {
  const currentVersion = await authorityAdvanced(db, preparation);
  if (currentVersion === null) return null;
  if (!await authorityChainConsumed(db, preparation, currentVersion)) return null;
  if (!await reservedAttemptsQuiesced(db, preparation)) return null;
  if (!await hasNoCompletionEvent(db, preparation)) return null;
  if (!await noReservedFileHalfPublished(preparation)) return null;
  return currentVersion;
}

/**
 * [공용 판정기] preparation 이 superseded 인가?
 * 1. 표지가 있으면 표지만이 최종 답(조건 미재평가).
 * 2. 없으면 조건 1-5 를 평가한다. 잠금 밖 호출은 writeMarker:false 로 판정만 한다
 *    (heartbeat-pause-invalidation·사전 inventory 재독기 — 표지 없이도 판정은 유효해야
 *    resume 직후의 mission cancel 이 실패하지 않는다).
 * 3. writeMarker:true 는 오직 잠금을 잡은 admission 트랜잭션만 넘긴다(명시적 플래그 —
 *    트랜잭션 여부 추론 금지). 표지는 onConflictDoNothing 멱등 삽입 후 감사 로그로 남긴다.
 */
export async function isQaRemediationPreparationSuperseded(db: EvaluateDb, preparation: QaRemediationPreparation,
  opts: { writeMarker: boolean }): Promise<boolean> {
  if (await readQaRemediationSupersededMarker(db, preparation)) return true;
  const currentVersion = await evaluateSupersedeConditions(db, preparation);
  if (currentVersion === null) return false;
  if (!opts.writeMarker) return true;
  await db.insert(workflowTransitionEvents).values({
    companyId: preparation.companyId,
    missionId: preparation.missionId,
    workflowRunId: preparation.workflowRunId,
    workflowStepRunId: preparation.producer.stepRunId,
    issueId: preparation.producer.issueId,
    eventType: QA_REMEDIATION_SUPERSEDED_EVENT_TYPE,
    layer: "workflow_validation",
    idempotencyKey: qaRemediationSupersededMarkerKey(preparation.preparationId),
    payload: {
      kind: "qa_remediation_superseded",
      schemaVersion: 1,
      preparationId: preparation.preparationId,
      preparationEventId: preparation.preparationId,
      sourceEventType: QA_REMEDIATION_PREPARATION_EVENT_TYPE,
      dispatchAuthorityVersionFrom: preparation.dispatchAuthorityVersion,
      dispatchAuthorityVersionTo: currentVersion,
      observedAt: new Date().toISOString(),
    },
  }).onConflictDoNothing();
  logger.info({ companyId: preparation.companyId, missionId: preparation.missionId,
    workflowRunId: preparation.workflowRunId, preparationId: preparation.preparationId,
    dispatchAuthorityVersion: { from: preparation.dispatchAuthorityVersion, to: currentVersion } },
    "qa remediation preparation superseded by consumed dispatch authority advance");
  return true;
}
