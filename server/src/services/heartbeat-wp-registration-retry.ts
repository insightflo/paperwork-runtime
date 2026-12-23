// server/src/services/heartbeat-wp-registration-retry.ts
//
// [wp registration auto-recovery] heartbeat.ts 에서 기계적 분리된 보조 모듈(#676 패턴).
// [계약] 구조적 권위만 사용한다: 재시도 예산은 issue.artifact_work_product_missing_auto_blocked
//   구조화 activity_log 행 개수로만 계산하고, 코멘트·stdout·자연어는 절대 권위로 읽지 않는다.
//   첫 게이트 적중 시 이슈를 blocked 로 바꾸지 않고 등록 전용(registration-only) 프로듀서 재시도를
//   1회 큐잉하며, 두 번째 적중부터는 heartbeat.ts 의 기존 blocked + 오너 에스컬레이션 경로를 그대로
//   따른다. 산출물 등록 게이트 자체(work-product DB 레코드 권위)는 변경하지 않는다.
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { activityLog, agentWakeupRequests, issues, workflowRuns, workflowStepRuns } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import type { WakeupOptions } from "./heartbeat-wake-context.js";
import {
  acknowledgeTerminalReleaseObligation, readTerminalReleaseAcknowledgment,
  type TerminalReleaseManifest,
} from "./heartbeat-terminal-release-continuation.js";
import { PROMOTED_REJECT_ISSUE_STATUSES } from "./heartbeat-queue-lifecycle.js";

/** 재시도 예산 — 첫 적중 1회만 등록 전용 재시도를 허용한다(bounded). */
export const WORK_PRODUCT_REGISTRATION_RETRY_BUDGET = 1;

/** 재시도 웨이크에 실리는 등록 전용 지시문(120자 이하 — terminal release 검증 한도와 호환). */
export const WORK_PRODUCT_REGISTRATION_RETRY_REQUIRED_ACTION =
  "register required work product via Workflow API; use type=artifact for image assets; then workflow/complete";

export type WorkProductRegistrationRetryEntry = {
  readonly companyId: string;
  readonly issueId: string;
  readonly agentId: string;
  readonly missionId: string | null;
  readonly attempt: number;
  readonly requiredAction: string;
};

type RetryEnqueueWakeup = (agentId: string, opts: WakeupOptions) => Promise<unknown>;

export type WorkProductRegistrationRetryWakePlan = {
  readonly reason: "work_product_registration_retry";
  readonly triggerDetail: string;
  readonly contextSnapshot: Record<string, unknown>;
  readonly source: "on_demand";
  readonly requestedByActorType: "system";
  readonly requestedByActorId: "heartbeat";
  readonly idempotencyKey: string;
};

/** 등록 재시도 웨이크의 reason·context·멱등 키를 하나의 빌더로 정의한다(non-terminal 플러시와 drain 공유). */
export function workProductRegistrationRetryWakePlan(
  entry: WorkProductRegistrationRetryEntry,
): WorkProductRegistrationRetryWakePlan {
  return {
    reason: "work_product_registration_retry",
    triggerDetail: "work product registration missing after successful run",
    contextSnapshot: {
      issueId: entry.issueId,
      ...(entry.missionId ? { missionId: entry.missionId } : {}),
      requiredAction: entry.requiredAction,
      attempt: entry.attempt,
    },
    source: "on_demand",
    requestedByActorType: "system",
    requestedByActorId: "heartbeat",
    idempotencyKey: `wp-registration-retry:${entry.issueId}:${entry.attempt}`,
  };
}

/**
 * 해당 이슈의 구조화 게이트 activity 행 수를 센다(재시도 예산 판정의 유일한 권위).
 * entity_type/entity_id 를 함께 묶어 다른 엔티티의 동일 action 행을 포함하지 않는다.
 */
export async function countPriorWorkProductRegistrationAutoBlocks(
  db: Pick<Db, "select">,
  companyId: string,
  issueId: string,
): Promise<number> {
  const rows = await db
    .select({ id: activityLog.id })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, issueId),
      eq(activityLog.action, "issue.artifact_work_product_missing_auto_blocked"),
    ));
  return rows.length;
}

/**
 * post-transaction 등록 전용 재시도 플러시. 예산 안(attempt <= budget)의 각 항목에 대해
 * live wake coverage 가 없을 때 정확히 한 번(멱등 키) 프로듀서 웨이크를 큐잉한다.
 * 개별 항목 실패는 closeout 을 깨지 않는다(missing-evidence 후속과 동일한 계약).
 */
export async function flushWorkProductRegistrationRetries(
  db: Db,
  enqueueWakeup: RetryEnqueueWakeup,
  entries: ReadonlyArray<WorkProductRegistrationRetryEntry>,
): Promise<void> {
  if (entries.length === 0) return;
  const { hasLiveWakeCoverage } = await import("./missions/qa-rework-cap-oversight-wake.js");
  for (const entry of entries) {
    try {
      const covered = await hasLiveWakeCoverage(db, entry.companyId, entry.issueId);
      if (!covered) {
        await enqueueWakeup(entry.agentId, workProductRegistrationRetryWakePlan(entry));
      }
    } catch (err) {
      logger.warn({ err, issueId: entry.issueId, attempt: entry.attempt }, "work-product registration retry wakeup failed");
    }
  }
}

export type TerminalRegistrationRetryDrainResult = { kind: "handled" } | { kind: "held"; reason: string };
type RetryDrainDeps = {
  readonly db: Db;
  readonly enqueueWakeup: (agentId: string, opts?: WakeupOptions) => Promise<unknown>;
};

async function acknowledgeRetryObligation(deps: RetryDrainDeps, eventId: string,
  effectKey: string): Promise<TerminalRegistrationRetryDrainResult> {
  const ack = await acknowledgeTerminalReleaseObligation(deps.db, eventId, effectKey);
  if (ack.kind === "held") return { kind: "held", reason: ack.reason };
  const reread = await readTerminalReleaseAcknowledgment(deps.db, eventId, effectKey);
  if (reread.kind !== "acknowledged") {
    return { kind: "held", reason: reread.kind === "held" ? reread.reason : "terminal_registration_retry_ack_not_durable" };
  }
  return { kind: "handled" };
}

/** [S1-6] 현재 시도가 이미 대체된 경우: enqueue 하지 않고 ack 만 남긴다(영구 재스캔 방지). */
async function supersede(deps: RetryDrainDeps, eventId: string, effectKey: string,
  reason: string, context: Record<string, unknown>) {
  logger.warn({ ...context, reason }, "terminal registration retry superseded; obligation acknowledged without enqueue");
  return acknowledgeRetryObligation(deps, eventId, effectKey);
}

async function handleTerminalRegistrationRetryObligation(deps: RetryDrainDeps, eventId: string,
  manifest: TerminalReleaseManifest, obligation: TerminalReleaseManifest["obligations"][number]): Promise<TerminalRegistrationRetryDrainResult> {
  const { action } = obligation;
  if (action.kind !== "work_product_registration_retry") return { kind: "handled" };
  const source = manifest.source;
  const prior = await readTerminalReleaseAcknowledgment(deps.db, eventId, obligation.effectKey);
  if (prior.kind === "acknowledged") return { kind: "handled" };
  if (prior.kind === "held") return { kind: "held", reason: prior.reason };
  // [스코프] manifest 원본과 company/issue/agent/mission 이 정확히 일치해야 한다.
  if (action.companyId !== source.companyId || action.issueId !== source.issueId
    || action.agentId !== source.agentId || action.missionId !== source.missionId) {
    return { kind: "held", reason: "terminal_registration_retry_scope_mismatch" };
  }
  const [issue] = await deps.db.select({ status: issues.status, missionId: issues.missionId }).from(issues)
    .where(and(eq(issues.id, action.issueId), eq(issues.companyId, action.companyId)));
  if (!issue || issue.missionId !== source.missionId) {
    return { kind: "held", reason: "terminal_registration_retry_issue_scope_changed" };
  }
  // [현재 시도 확인] 원본 시도가 여전히 유효한지: 예산 초과·완결/취소·재시도·세대 진행은 대체로 본다.
  if (action.attempt > WORK_PRODUCT_REGISTRATION_RETRY_BUDGET) {
    return supersede(deps, eventId, obligation.effectKey, "terminal_registration_retry_attempt_above_budget",
      { attempt: action.attempt, budget: WORK_PRODUCT_REGISTRATION_RETRY_BUDGET });
  }
  const [workflow] = await deps.db.select({ status: workflowRuns.status,
    missionId: workflowRuns.missionId, dispatchAuthorityVersion: workflowRuns.dispatchAuthorityVersion })
    .from(workflowRuns).where(and(eq(workflowRuns.id, source.workflowRunId), eq(workflowRuns.companyId, source.companyId)));
  const [step] = await deps.db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, source.workflowStepRunId));
  if (!workflow || workflow.missionId !== source.missionId
    || workflow.dispatchAuthorityVersion !== source.dispatchAuthorityVersion
    || workflow.status === "cancelled" || workflow.status === "completed"
    || !step || step.workflowRunId !== source.workflowRunId || step.stepId !== source.stepId
    || step.issueId !== source.issueId || step.executionGeneration !== source.executionGeneration
    || step.retryCount !== source.retryCount || step.iterationIndex !== source.iterationIndex
    || step.dispatchOwnerHeartbeatRunId !== source.heartbeatRunId
    || (step.status !== "running" && step.status !== "failed")
    || PROMOTED_REJECT_ISSUE_STATUSES.has(issue.status)) {
    return supersede(deps, eventId, obligation.effectKey, "terminal_registration_retry_source_attempt_superseded",
      { workflowStatus: workflow?.status ?? null, stepStatus: step?.status ?? null, issueStatus: issue.status,
        stepExecutionGeneration: step?.executionGeneration ?? null, stepRetryCount: step?.retryCount ?? null });
  }
  // [멱등] 같은 키의 웨이크 행이 어떤 상태로든 있으면 이미 처리된 것이다(skipped 포함).
  const plan = workProductRegistrationRetryWakePlan({
    companyId: action.companyId, issueId: action.issueId, agentId: action.agentId,
    missionId: action.missionId, attempt: action.attempt, requiredAction: action.requiredAction,
  });
  const existing = await deps.db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, action.companyId), eq(agentWakeupRequests.idempotencyKey, plan.idempotencyKey)));
  if (existing.length > 0) return acknowledgeRetryObligation(deps, eventId, obligation.effectKey);
  const { hasLiveWakeCoverage } = await import("./missions/qa-rework-cap-oversight-wake.js");
  if (await hasLiveWakeCoverage(deps.db, action.companyId, action.issueId)) {
    return acknowledgeRetryObligation(deps, eventId, obligation.effectKey);
  }
  // 승인된 run 이 이슈 주인을 넘겨받으므로 ack 는 사후 원본 재판독 없이 한다(계획 스펙 2).
  await deps.enqueueWakeup(action.agentId, plan);
  const [wake] = await deps.db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, action.companyId), eq(agentWakeupRequests.idempotencyKey, plan.idempotencyKey)));
  if (!wake || wake.agentId !== action.agentId || wake.issueId !== action.issueId
    || wake.missionId !== action.missionId) {
    return { kind: "held", reason: "terminal_registration_retry_wake_not_durable" };
  }
  return acknowledgeRetryObligation(deps, eventId, obligation.effectKey);
}

/** [S1-6] terminalSource 종료 manifest 의 등록 재시도 의무를 엄격 원본 확인보다 먼저 처리한다. */
export async function drainTerminalWorkProductRegistrationRetryObligations(
  deps: RetryDrainDeps, eventId: string, manifest: TerminalReleaseManifest,
): Promise<TerminalRegistrationRetryDrainResult> {
  for (const obligation of manifest.obligations) {
    if (obligation.action.kind !== "work_product_registration_retry") continue;
    const outcome = await handleTerminalRegistrationRetryObligation(deps, eventId, manifest, obligation);
    if (outcome.kind === "held") return outcome;
  }
  return { kind: "handled" };
}
