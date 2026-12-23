// server/src/services/workflow/human-wait-engine-card.ts
//
// [APPROVAL-GATE-1224] human_wait 카드의 공유 '엔진 카드' 규칙과 실행(run) 회복 보조.
// 공유 규칙(브리프 개정 2판, 단일 판정): 엔진 카드 = 현재 세대 요청 키 아래 sourceType 이
// workflow_human_wait 이고 requestedByAgentId·requestedByUserId 가 모두 null 인 카드.
// 그 키 아래 다른 카드(사전 생성 등)는 신뢰하지 않는다 — 단계는 대기로 남고 구조화 경고만 남긴다.
// 규칙 8/9: 자연어 파싱은 없고, 권위는 구조화된 operator_decisions 행뿐이다.
// [파일 분리] 요청 키·sourceType 상수를 이 파일이 소유하고 human-wait-card.ts 가 재수출한다
// (human-wait-card → 이 파일 단방향). dag-engine 은 heartbeat.ts 와 같은 지연 import 로
// dag-engine → … → human-wait-card → 이 파일 순환을 끊는다.
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { activityLog, operatorDecisions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import type { CreateOperatorDecisionInput } from "@paperwork/shared/types/operator-decision";
import { lockOperatorDecisionMissionFences } from "../missions/operator-decision-mission-scope.js";
import { logger } from "../../middleware/logger.js";

export const HUMAN_WAIT_SOURCE_TYPE = "workflow_human_wait";
export const HUMAN_WAIT_REQUEST_KEY_PREFIX = "human-wait:";

export interface HumanWaitRequestKeyParams {
  companyId: string;
  workflowRunId: string;
  stepKey: string;
  generation: number;
}

export type HumanWaitCardRow = typeof operatorDecisions.$inferSelect;
/** ensure 카드 트랜잭션 핸들(되살리기 갱신·활동 기록을 같은 트랜잭션에서 수행한다). */
type CascadeTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Deterministic idempotency key: identical (company, run, step, generation) inputs always
 * produce the same key, so retries hit the operator_decisions_company_request_uq index
 * instead of creating duplicate decision cards.
 */
export function buildHumanWaitRequestKey(params: HumanWaitRequestKeyParams): string {
  return `${HUMAN_WAIT_REQUEST_KEY_PREFIX}${params.companyId}:${params.workflowRunId}:${params.stepKey}:${params.generation}`;
}

/** 공유 술어 — 엔진 카드 판정(요청자가 전혀 없는 워크플로 엔진 발급 카드만 신뢰한다). */
export function isHumanWaitEngineCard(card: {
  sourceType: string;
  requestedByAgentId: string | null | undefined;
  requestedByUserId: string | null | undefined;
}): boolean {
  return card.sourceType === HUMAN_WAIT_SOURCE_TYPE
    && card.requestedByAgentId == null
    && card.requestedByUserId == null;
}

function warnUntrustedHumanWaitCard(
  card: { id: string; requestKey: string; sourceType: string; status: string },
  where: string,
): void {
  logger.warn({
    code: "human_wait_card_untrusted",
    operatorDecisionId: card.id,
    requestKey: card.requestKey,
    sourceType: card.sourceType,
    status: card.status,
    where,
  }, "human_wait request key is held by a non-engine card; the step stays waiting");
}

/**
 * [5 stuck 면제] pending human_wait 단계의 엔진 카드가 pending|resolved 인 run 은 stuck 실패
 * 처리에서 제외한다. 카드가 없으면(게이트 미도달) 기존대로 실패 — 의존 재계산은 필요 없다
 * (카드는 단계 도달 시에만 생긴다).
 */
export async function hasPendingHumanWaitEngineCard(db: Db, input: {
  companyId: string;
  workflowRunId: string;
  pendingSteps: ReadonlyArray<{ stepId: string; executionGeneration: number }>;
}): Promise<boolean> {
  const keys = input.pendingSteps.map((step) => buildHumanWaitRequestKey({
    companyId: input.companyId,
    workflowRunId: input.workflowRunId,
    stepKey: step.stepId,
    generation: step.executionGeneration,
  }));
  if (keys.length === 0) return false;
  const rows = await db.select().from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, input.companyId),
    inArray(operatorDecisions.requestKey, keys),
  ));
  let waiting = false;
  for (const row of rows) {
    if (!isHumanWaitEngineCard(row)) {
      warnUntrustedHumanWaitCard(row, "hasPendingHumanWaitEngineCard");
      continue;
    }
    if (row.status === "pending" || row.status === "resolved") waiting = true;
  }
  return waiting;
}

/**
 * [3 route 재개] resolve 커밋 뒤(트랜잭션 외부) 엔진 카드의 run 이 running 일 때만
 * syncWorkflowRunState(db, runId, "workflow_reconciler") 로 잇는다. requireRunning 옵션은
 * 효과가 없으므로(workflow-step-materialization descope D3) 호출자가 직접 확인한다.
 * [S3-3 1] run 조회 포함 전체가 try 안에 있다 — 커밋된 결정 뒤의 오류는 기록만 하고 응답은 200 유지.
 */
export async function resumeHumanWaitRunAfterResolve(db: Db, decision: {
  id: string;
  companyId: string;
  sourceType: string;
  requestedBy: { type: string; id: string } | null;
  sourceContext: { workflowRunId?: string | null } | null;
}): Promise<void> {
  // [S3-3 1] non-human_wait 조기 반환은 그대로 두고 이후 전부(run 조회 포함)를 try 안에서 수행한다.
  if (decision.sourceType !== HUMAN_WAIT_SOURCE_TYPE || decision.requestedBy !== null) return;
  try {
    const runId = decision.sourceContext?.workflowRunId ?? null;
    if (!runId) return;
    const [run] = await db.select({ status: workflowRuns.status }).from(workflowRuns)
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.companyId, decision.companyId))).limit(1);
    if (!run || run.status !== "running") return;
    const { syncWorkflowRunState } = await import("./dag-engine.js");
    await syncWorkflowRunState(db, runId, "workflow_reconciler");
  } catch (error) {
    logger.warn({ err: error, operatorDecisionId: decision.id, workflowRunId: decision.sourceContext?.workflowRunId ?? null },
      "human_wait run resume after operator decision resolve failed; periodic reconciliation will retry");
  }
}

/**
 * [4 주기 재개] running run 중 pending human_wait 단계의 엔진 카드가 더 이상 pending 이
 * 아닌 것(resolved|cancelled)을 찾아 syncWorkflowRunState 로 잇는다. resolve 직후 동기화가
 * 유실된 경우(크래시)와 sweep 이 취소한 카드의 재무장(5b)을 deadlock/stuck 정리보다 먼저
 * 처리한다. 하나의 run 실패가 다른 run 의 재개를 막지 않는다.
 */
export async function reconcileHumanWaitResumableRuns(db: Db): Promise<{ synced: number; failed: number }> {
  const rows = await db.selectDistinct({ runId: workflowRuns.id })
    .from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .innerJoin(operatorDecisions, and(
      eq(operatorDecisions.companyId, workflowRuns.companyId),
      sql`${operatorDecisions.requestKey} = ${HUMAN_WAIT_REQUEST_KEY_PREFIX} || ${workflowRuns.companyId}::text || ':' || ${workflowRuns.id}::text || ':' || ${workflowStepRuns.stepId} || ':' || ${workflowStepRuns.executionGeneration}::text`,
    ))
    .where(and(
      eq(workflowRuns.status, "running"),
      eq(workflowStepRuns.status, "pending"),
      eq(operatorDecisions.sourceType, HUMAN_WAIT_SOURCE_TYPE),
      isNull(operatorDecisions.requestedByAgentId),
      isNull(operatorDecisions.requestedByUserId),
      inArray(operatorDecisions.status, ["resolved", "cancelled"]),
    ));
  let synced = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const { syncWorkflowRunState } = await import("./dag-engine.js");
      await syncWorkflowRunState(db, row.runId, "workflow_reconciler");
      synced += 1;
    } catch (error) {
      failed += 1;
      logger.warn({ err: error, workflowRunId: row.runId }, "periodic human_wait run resume failed");
    }
  }
  return { synced, failed };
}

/** [5b] sweep 가 run 상태 변화로 취소한 카드인지 — 최신 cancel 활동의 구조화 details 로만 판정. */
async function wasCancelledByRunStatusSweep(db: Pick<Db, "select">, cardId: string): Promise<boolean> {
  const [latest] = await db.select({ details: activityLog.details }).from(activityLog)
    .where(and(eq(activityLog.entityId, cardId), eq(activityLog.action, "operator_decision.cancelled")))
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1);
  const details = latest?.details ?? null;
  return details?.reason === "target_changed"
    && Array.isArray(details.mismatch)
    && (details.mismatch as unknown[]).includes("workflowRunStatus");
}

/** [APPROVAL-GATE-1224] 요청 키에서 (companyId, runId, generation 이 알려진) stepKey 를 정확히 되찾는다. */
export function parseHumanWaitStepKeyFromRequestKey(
  requestKey: string,
  companyId: string,
  workflowRunId: string,
  generation: number,
): string | null {
  const head = `${HUMAN_WAIT_REQUEST_KEY_PREFIX}${companyId}:${workflowRunId}:`;
  const tail = `:${generation}`;
  return requestKey.startsWith(head) && requestKey.endsWith(tail)
    ? requestKey.slice(head.length, requestKey.length - tail.length)
    : null;
}

/** definition.stepsJson 에서 이 단계의 정의(이름·의존 목록)만 읽는다 — 구조화 데이터 읽기, 파싱 아님. */
export function readHumanWaitStepDefinition(
  stepsJson: unknown,
  stepKey: string,
): { name: string | null; dependencies: string[] } | null {
  if (!Array.isArray(stepsJson)) return null;
  for (const entry of stepsJson) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id !== stepKey) continue;
    const dependencies = Array.isArray(row.dependencies)
      ? row.dependencies.filter((value): value is string => typeof value === "string")
      : Array.isArray(row.dependsOn)
        ? row.dependsOn.filter((value): value is string => typeof value === "string")
        : [];
    const name = typeof row.name === "string" ? row.name : typeof row.title === "string" ? row.title : null;
    return { name, dependencies };
  }
  return null;
}

/** 기계 생성 옵션 팩트(Required role / Timeout) 값을 다시 읽는다 — 표시 전용, 미일치시 무시. */
export function readHumanWaitTemplateFact(
  create: { definition: { options: ReadonlyArray<{ facts: ReadonlyArray<{ label: string; value: string }> }> } },
  label: string,
): string | null {
  for (const option of create.definition.options) {
    const fact = option.facts.find((candidate) => candidate.label === label);
    if (fact) return fact.value;
  }
  return null;
}

/** [S3-3 4] Timeout 팩트를 분 단위로 읽는다 — 비숫자·비양수는 제한시간 없음으로 문구에서 뺀다(NaN 금지). */
export function readHumanWaitTimeoutMinutes(create: Parameters<typeof readHumanWaitTemplateFact>[0]): number | null {
  const fact = readHumanWaitTemplateFact(create, "Timeout");
  if (fact == null) return null;
  const minutes = Number(fact.replace(" minutes", ""));
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

/**
 * [엔진 카드 규칙 + 5b] ensure 트랜잭션 안에서 기존 카드 1장을 정산해 게이트가 읽을 행을 정한다.
 * - 미신뢰 카드(요청자 있음 등): 아무 것도 쓰지 않고 in-memory pending 행 반환(게이트가 대기 유지).
 * - 엔진 카드 cancelled + 최신 cancel 원인이 target_changed/workflowRunStatus:
 *   run 이 running 이면 CAS(status='cancelled'→pending, cancelledAt 해제) 로 되살리고 활동을 남긴다.
 *   갱신이 0행이면(동시 resolve/cancel 승리) 카드를 다시 읽어 그 행을 반환한다(낡은 cancelled 금지).
 *   run 이 running 이 아니면 아무 것도 쓰지 않고 in-memory pending(보류) — run 이 여전히 failed 인
 *   sync(guard off)에서 대기 단계가 실패로 영구화되는 것을 막는다.
 * - 그 외 cancelled(사람·미션 정리): 그대로 반환(거절 분류 — 기존 동작).
 */
export async function settleExistingHumanWaitCard(tx: CascadeTx, card: HumanWaitCardRow): Promise<HumanWaitCardRow> {
  if (!isHumanWaitEngineCard(card)) {
    warnUntrustedHumanWaitCard(card, "settleExistingHumanWaitCard");
    return { ...card, status: "pending", result: null };
  }
  if (card.status !== "cancelled") return card;
  if (!(await wasCancelledByRunStatusSweep(tx, card.id))) return card;
  const runId = (card.sourceContext as { workflowRunId?: string | null })?.workflowRunId ?? null;
  const [run] = runId
    ? await tx.select({ status: workflowRuns.status }).from(workflowRuns)
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.companyId, card.companyId))).limit(1)
    : [];
  if (!run || run.status !== "running") {
    return { ...card, status: "pending" };
  }
  const now = new Date();
  const [rearmed] = await tx.update(operatorDecisions).set({
    status: "pending", cancelledAt: null, updatedAt: now,
  }).where(and(eq(operatorDecisions.id, card.id), eq(operatorDecisions.status, "cancelled"))).returning();
  if (!rearmed) {
    const [current] = await tx.select().from(operatorDecisions).where(eq(operatorDecisions.id, card.id)).limit(1);
    return current ?? card;
  }
  await tx.insert(activityLog).values({
    companyId: card.companyId,
    actorType: "system",
    actorId: "workflow-human-wait-gate",
    action: "operator_decision.rearmed",
    entityType: "operator_decision",
    entityId: card.id,
    details: {
      schemaVersion: 1,
      operatorDecisionId: card.id,
      requestKey: card.requestKey,
      reason: "workflow_run_running_again",
      rearmedAt: now.toISOString(),
      workflowRunId: runId,
    },
  });
  return rearmed;
}

/**
 * [S3-3 2] (companyId, requestKey) 사전 조회가 기존 카드를 찾으면 콘텐츠 질의·검증 없이 오늘과 같은
 * 트랜잭션·미션 펜스 안에서 정산한다. 사전 읽기는 분기 선택일 뿐 — 펜스 안 재읽기 행을 정산하고, 없으면 null.
 */
export async function settlePreexistingHumanWaitCard(
  db: Db, companyId: string, create: CreateOperatorDecisionInput,
): Promise<{ card: HumanWaitCardRow; created: boolean } | null> {
  const [preRead] = await db.select().from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.requestKey, create.requestKey))).limit(1);
  if (preRead == null) return null;
  return db.transaction(async (tx) => {
    await lockOperatorDecisionMissionFences(tx, companyId, create);
    const [current] = await tx.select().from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.requestKey, create.requestKey))).limit(1);
    return current == null ? null : { card: await settleExistingHumanWaitCard(tx, current), created: false };
  });
}
