import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db, heartbeatRuns } from "@paperwork/db";
import {
  activityLog, agentWakeupRequests, agents, issueComments,
  heartbeatRuns as heartbeatRunsTable,
  issues, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { insertMissingEvidenceOperatorCard, type MissingEvidenceCardEntry } from "./missions/missing-evidence-card.js";
import { isMissionTerminalOperatorDecisionRejection } from "./missions/operator-decision-mission-scope.js";
import { handleDelegatedArtifactHandback } from "./delegated-artifact-handback.js";
import {
  flushWorkProductRegistrationRetries,
  type WorkProductRegistrationRetryEntry,
} from "./heartbeat-wp-registration-retry.js";
import type { createRequestChangesOwnerAction } from "./heartbeat-request-changes-owner-action.js";
import type { TerminalReleaseManifest } from "./heartbeat-terminal-release-continuation.js";
import { buildMissingWorkflowValidationVerdictGateComment } from "./heartbeat-validation-presentation.js";
import { runText } from "./heartbeat-run-presentation.js";
import { lifecycleInFlightClause } from "./heartbeat-finalization/lifecycle-active.js";
import type { WakeupOptions } from "./heartbeat-wake-context.js";

// [S1-7 verdict re-request] 공식 workflow_validation_verdict 없이 성공 종료한 검증자에게 한 번 더
//   결과 제출을 묻는 재확인(re-request) 모듈. 권위는 구조화된 activity_log 행
//   (issue.workflow_validation_verdict_rerequested) 과 agent_wakeup_requests 멱등 키뿐이고,
//   코멘트·stdout·자연어는 절대 권위로 읽지 않는다(규칙 9).
export const WORKFLOW_VERDICT_REREQUEST_BUDGET = 1;

/** 재확인 웨이크의 contextSnapshot.requiredAction 값(120자 이하 — manifest 검증 한도 호환). */
export const WORKFLOW_VERDICT_REREQUEST_REQUIRED_ACTION =
  "submit the official workflow validation verdict via POST /api/issues/:id/workflow/verdict (no re-validation needed)";

export function workflowVerdictRerequestWakeKey(input: {
  readonly issueId: string; readonly workflowStepRunId: string; readonly generation: number;
}): string {
  return `workflow-verdict-rerequest:${input.issueId}:${input.workflowStepRunId}:${input.generation}`;
}

/** 플러시(non-terminal) 종료용 재확인 항목 — 멱등 키와 원본 식별을 행 자체가 실는다. */
export type WorkflowVerdictRerequestEntry = MissingEvidenceCardEntry & {
  readonly verdictRerequestKey: string;
  readonly sourceRunId: string;
  readonly workflowRunId: string | null;
  readonly workflowStepRunId: string | null;
  readonly stepId: string | null;
  readonly generation: number;
};

export function isWorkflowVerdictRerequestEntry(
  entry: MissingEvidenceCardEntry | WorkflowVerdictRerequestEntry,
): entry is WorkflowVerdictRerequestEntry {
  return typeof (entry as WorkflowVerdictRerequestEntry).verdictRerequestKey === "string";
}

/** [S1-7 carve-out] qa-remediation 재점검 디스패치의 구조화 actor 식별자(insert 사이트 전용). */
const QA_REMEDIATION_DISPATCH_ACTOR_ID = "workflow:qa-remediation";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type VerdictRerequestWake = Pick<typeof agentWakeupRequests.$inferSelect,
  "requestedByActorId" | "idempotencyKey" | "payload">;

/**
 * [S1-7 carve-out] correction followup / v2 refire 재점검 디스패치 판별.
 *   이 wake 들은 verdict 권위가 이미 기록된 원천 verdict + correction 소비 계약에 있고 자체
 *   bounded 재배달(followup-reconcile)을 가진다. 판별은 기계 생성 컬럼(actor·멱등 키·payload 키)
 *   만 읽는다(규칙 9 — 자연어·코멘트 아님).
 */
function isQaRemediationRecheckDispatchWake(wake: VerdictRerequestWake): boolean {
  return wake.requestedByActorId === QA_REMEDIATION_DISPATCH_ACTOR_ID
    || wake.idempotencyKey?.startsWith("qa-remediation-refire-v2:") === true
    || wake.idempotencyKey?.startsWith("qa-correction-wake:") === true
    || (isRecord(wake.payload) && (Object.hasOwn(wake.payload, "qaRemediationCompletion")
      || Object.hasOwn(wake.payload, "qaCorrectionFollowup")));
}

type VerdictRerequestTx = Pick<Db, "select" | "insert" | "update">;
type VerdictRerequestIssue = Pick<typeof issues.$inferSelect,
  "id" | "companyId" | "projectId" | "missionId" | "status" | "assigneeAgentId">;
type VerdictRerequestRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId">;
export type WorkflowVerdictRerequestLedger = {
  readonly workflowRunId: string | null;
  readonly workflowStepRunId: string | null;
  readonly stepId: string | null;
};
export type InvocationBlockCheck = (
  companyId: string,
  agentId: string,
  context?: { issueId?: string | null; projectId?: string | null },
) => Promise<unknown>;

function buildWorkflowVerdictRerequestComment(run: typeof heartbeatRuns.$inferSelect, issueId: string): string {
  return [
    runText(run, "## 검증 결과 재확인 요청: workflow_validation_verdict_rerequested\n이번 실행은 성공했지만 공식 검증 결과가 아직 없습니다. 검증을 다시 수행하지 않아도 됩니다 — 이미 검토한 내용이라면 결과만 제출해 주세요.", "## Verdict re-request: workflow_validation_verdict_rerequested\nThe run finished, but the official validation verdict is still missing. You do not need to re-run the validation — if you already reviewed it, just submit the verdict."),
    `- 제출 방법(공식 API): \`POST /api/issues/${issueId}/workflow/verdict\``,
    runText(run, "- 댓글이나 실행 결과 텍스트는 공식 검증 결과로 인정되지 않습니다. 판단이 어렵다면 INSUFFICIENT_EVIDENCE verdict 를 reason 와 함께 제출해 주세요.", "- Comments and run output text are not accepted as the official verdict. If the artifact cannot be judged, submit the INSUFFICIENT_EVIDENCE verdict with the reason."),
  ].join("\n");
}

/**
 * [S1-7 Spec 1·2·6] 첫 미제출 판정과 재확인 기록. 예산은 구조화 activity 행 수(같은 issue·stepRun·generation)
 *   로만 계산한다. 재확인 조건이 하나라도 실패하면 null (호출부는 기존 blocked 경로를 그대로 따른다).
 */
export async function queueWorkflowVerdictRerequest(
  tx: VerdictRerequestTx,
  input: {
    readonly issue: VerdictRerequestIssue;
    readonly run: VerdictRerequestRun;
    readonly ledger: WorkflowVerdictRerequestLedger;
    readonly getInvocationBlock: InvocationBlockCheck;
  },
): Promise<WorkflowVerdictRerequestEntry | null> {
  const { issue, run, ledger } = input;
  const workflowStepRunId = ledger.workflowStepRunId;
  if (!workflowStepRunId) return null;
  // [S1-7 carve-out] 원천 run 이 qa-remediation 재점검 디스패치(correction followup·v2 refire)면
  //   재확인하지 않는다: 이 흐름의 verdict 권위는 이미 기록된 원천 verdict 와 correction 소비
  //   계약이고 자체 bounded 재배달이 있으므로, 재확인 웨이크를 얹으면 같은 검증자가 이중으로
  //   재파견된다. 첫 미제출도 오늘의 차단 경로(호출부 blocked 폴백)를 그대로 따른다.
  const [sourceRun] = await tx.select({ wakeupRequestId: heartbeatRunsTable.wakeupRequestId })
    .from(heartbeatRunsTable)
    .where(and(eq(heartbeatRunsTable.id, run.id), eq(heartbeatRunsTable.companyId, issue.companyId)))
    .limit(1);
  if (sourceRun?.wakeupRequestId) {
    const [sourceWake] = await tx.select({
      requestedByActorId: agentWakeupRequests.requestedByActorId,
      idempotencyKey: agentWakeupRequests.idempotencyKey,
      payload: agentWakeupRequests.payload,
    }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.id, sourceRun.wakeupRequestId),
      eq(agentWakeupRequests.companyId, issue.companyId),
    )).limit(1);
    if (sourceWake && isQaRemediationRecheckDispatchWake(sourceWake)) return null;
  }
  const [step] = await tx.select({ stepId: workflowStepRuns.stepId, executionGeneration: workflowStepRuns.executionGeneration })
    .from(workflowStepRuns).where(and(
      eq(workflowStepRuns.id, workflowStepRunId), eq(workflowStepRuns.issueId, issue.id),
    )).limit(1);
  if (!step) return null;
  const generation = step.executionGeneration;
  const priorRows = await tx.select({ details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
    eq(activityLog.action, "issue.workflow_validation_verdict_rerequested"),
  ));
  const priorCount = priorRows.filter((row) => {
    const details = isRecord(row.details) ? row.details : null;
    return details?.workflowStepRunId === workflowStepRunId && details?.generation === generation;
  }).length;
  if (priorCount >= WORKFLOW_VERDICT_REREQUEST_BUDGET) return null;
  const [workflow] = await tx.select({ status: workflowRuns.status }).from(workflowRuns)
    .where(and(eq(workflowRuns.id, ledger.workflowRunId ?? ""), eq(workflowRuns.companyId, issue.companyId))).limit(1);
  if (!workflow || workflow.status !== "running") return null;
  const [agent] = await tx.select({ status: agents.status }).from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, issue.companyId))).limit(1);
  if (!agent || agent.status === "paused" || agent.status === "terminated" || agent.status === "pending_approval") return null;
  try {
    if (await input.getInvocationBlock(issue.companyId, run.agentId, { issueId: issue.id, projectId: issue.projectId })) return null;
  } catch {
    return null;
  }
  const now = new Date();
  await tx.update(issues).set({
    status: "in_progress", checkoutRunId: null, executionRunId: null, executionAgentNameKey: null,
    executionLockedAt: null, completedAt: null, updatedAt: now,
  }).where(eq(issues.id, issue.id));
  const [runRow] = await tx.select().from(heartbeatRunsTable)
    .where(and(eq(heartbeatRunsTable.id, run.id), eq(heartbeatRunsTable.companyId, issue.companyId))).limit(1);
  if (runRow) {
    await tx.insert(issueComments).values({
      companyId: issue.companyId, issueId: issue.id, authorAgentId: run.agentId,
      body: buildWorkflowVerdictRerequestComment(runRow, issue.id),
    });
  }
  await tx.insert(activityLog).values({
    companyId: issue.companyId, actorType: "system", actorId: "heartbeat",
    action: "issue.workflow_validation_verdict_rerequested", entityType: "issue", entityId: issue.id,
    agentId: run.agentId, runId: run.id,
    details: {
      previousStatus: issue.status, nextStatus: "in_progress", reason: "workflow_validation_verdict_missing",
      workflowRunId: ledger.workflowRunId, workflowStepRunId, stepId: step.stepId,
      generation, attempt: 1, budget: WORKFLOW_VERDICT_REREQUEST_BUDGET,
    },
  });
  return {
    companyId: issue.companyId, issueId: issue.id, agentId: run.agentId, missionId: issue.missionId ?? null,
    attempt: 1, requiredAction: WORKFLOW_VERDICT_REREQUEST_REQUIRED_ACTION,
    verdictRerequestKey: workflowVerdictRerequestWakeKey({ issueId: issue.id, workflowStepRunId, generation }),
    sourceRunId: run.id, workflowRunId: ledger.workflowRunId, workflowStepRunId, stepId: step.stepId, generation,
  };
}

/** 오늘의 미제출 차단 기록(이슈 blocked + 코멘트 + 구조화 activity) — tx/플러시/드레인 공용. */
export async function writeMissingWorkflowValidationVerdictBlock(
  db: VerdictRerequestTx,
  input: {
    readonly companyId: string; readonly issueId: string; readonly agentId: string; readonly runId: string;
    readonly previousStatus: string; readonly workflowRunId: string | null;
    readonly workflowStepRunId: string | null; readonly stepId: string | null;
  },
): Promise<void> {
  const now = new Date();
  await db.update(issues).set({
    status: "blocked", checkoutRunId: null, executionRunId: null, executionAgentNameKey: null,
    executionLockedAt: null, completedAt: null, updatedAt: now,
  }).where(eq(issues.id, input.issueId));
  const [run] = await db.select().from(heartbeatRunsTable)
    .where(and(eq(heartbeatRunsTable.id, input.runId), eq(heartbeatRunsTable.companyId, input.companyId))).limit(1);
  if (run) {
    await db.insert(issueComments).values({
      companyId: input.companyId, issueId: input.issueId, authorAgentId: input.agentId,
      body: buildMissingWorkflowValidationVerdictGateComment({ run }),
    });
  }
  await db.insert(activityLog).values({
    companyId: input.companyId, actorType: "system", actorId: "heartbeat",
    action: "issue.workflow_validation_verdict_missing_auto_blocked", entityType: "issue", entityId: input.issueId,
    agentId: input.agentId, runId: input.runId,
    details: {
      previousStatus: input.previousStatus, nextStatus: "blocked", reason: "workflow_validation_verdict_missing",
      workflowRunId: input.workflowRunId, workflowStepRunId: input.workflowStepRunId, stepId: input.stepId,
    },
  });
}

async function hasWorkflowValidationVerdictEvent(db: Pick<Db, "select">, input: {
  readonly companyId: string; readonly issueId: string; readonly workflowStepRunId: string | null;
  readonly generation: number;
}): Promise<boolean> {
  // 이번 세대(re-request generation)에 제출된 공식 verdict 만 재요청 무의미 판정의 근거가 된다.
  //   이전 세대 verdict 는 완료 게이트를 만족시키지 못하므로(ledger startedAt 창) 재요청/폴백을 막지 않는다.
  if (!input.workflowStepRunId) return false;
  const rows = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.issueId, input.issueId),
    eq(workflowTransitionEvents.workflowStepRunId, input.workflowStepRunId),
    eq(workflowTransitionEvents.executionGeneration, input.generation),
    eq(workflowTransitionEvents.eventType, "workflow_validation_verdict"),
  ));
  return rows.length > 0;
}

/** [S1-7 Spec 6] 폴백 차단 조건 — 이슈가 여전히 in_progress 이고 배달 증거가 전혀 없을 때만 참. */
async function shouldApplyWorkflowVerdictRerequestFallback(db: Db, input: {
  readonly companyId: string; readonly issueId: string; readonly workflowStepRunId: string | null;
  readonly generation: number; readonly sourceRunId: string; readonly verdictKey: string; readonly countDeferred: boolean;
}): Promise<boolean> {
  const [issue] = await db.select({ status: issues.status }).from(issues).where(and(
    eq(issues.companyId, input.companyId), eq(issues.id, input.issueId),
  )).limit(1);
  if (!issue || issue.status !== "in_progress") return false;
  if (await hasWorkflowValidationVerdictEvent(db, input)) return false;
  const liveWakeStatuses = input.countDeferred ? ["queued", "claimed", "deferred_issue_execution"] : ["queued", "claimed"];
  const liveWakes = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.issueId, input.issueId),
    inArray(agentWakeupRequests.status, liveWakeStatuses),
  )).limit(1);
  if (liveWakes.length > 0) return false;
  const liveRuns = await db.select({ id: heartbeatRunsTable.id }).from(heartbeatRunsTable).where(and(
    eq(heartbeatRunsTable.companyId, input.companyId), eq(heartbeatRunsTable.issueId, input.issueId),
    ne(heartbeatRunsTable.id, input.sourceRunId), await lifecycleInFlightClause(db),
  )).limit(1);
  if (liveRuns.length > 0) return false;
  const [verdictWake] = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.idempotencyKey, input.verdictKey),
  )).limit(1);
  if (verdictWake && !["skipped", "failed", "cancelled"].includes(verdictWake.status)) return false;
  return true;
}

function workflowVerdictRerequestWakePlan(entry: WorkflowVerdictRerequestEntry): WakeupOptions {
  return {
    reason: "missing_evidence_redispatch",
    triggerDetail: "official validation verdict missing after successful run",
    contextSnapshot: {
      issueId: entry.issueId,
      ...(entry.missionId ? { missionId: entry.missionId } : {}),
      requiredAction: entry.requiredAction,
      attempt: entry.attempt,
    },
    source: "on_demand",
    requestedByActorType: "system",
    requestedByActorId: "heartbeat",
    idempotencyKey: entry.verdictRerequestKey,
  };
}

/** [S1-7 Spec 3·4·6] 플러시(non-terminal) 종료의 재확인 웨이크 + 폴백 차단. */
export async function flushWorkflowVerdictRerequestEntries(
  deps: { db: Db; enqueueWakeup: (agentId: string, opts?: WakeupOptions) => Promise<unknown>; logger: ReleasePostTransactionLogger },
  entries: ReadonlyArray<WorkflowVerdictRerequestEntry>,
): Promise<void> {
  for (const entry of entries) {
    const existing = await deps.db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, entry.companyId), eq(agentWakeupRequests.idempotencyKey, entry.verdictRerequestKey),
    ));
    // 릴리스 이후·enqueue 직전에 이번 세대 verdict 가 이미 도착했으면 재요청은 무의미하다 —
    //   웨이크로 재체크아웃(issue.startedAt 갱신)하면 바로 앞의 늦은 verdict 를 무효화하므로 건너뛴다.
    const verdictAlreadyArrived = await hasWorkflowValidationVerdictEvent(deps.db, {
      companyId: entry.companyId, issueId: entry.issueId,
      workflowStepRunId: entry.workflowStepRunId, generation: entry.generation,
    });
    if (existing.length === 0 && !verdictAlreadyArrived) {
      try {
        await deps.enqueueWakeup(entry.agentId, workflowVerdictRerequestWakePlan(entry));
      } catch (err) {
        deps.logger.warn({ err, issueId: entry.issueId }, "workflow verdict re-request wakeup failed");
      }
    }
    try {
      const fallback = await shouldApplyWorkflowVerdictRerequestFallback(deps.db, {
        companyId: entry.companyId, issueId: entry.issueId, workflowStepRunId: entry.workflowStepRunId,
        generation: entry.generation, sourceRunId: entry.sourceRunId,
        verdictKey: entry.verdictRerequestKey, countDeferred: false,
      });
      if (fallback) {
        await writeMissingWorkflowValidationVerdictBlock(deps.db, {
          companyId: entry.companyId, issueId: entry.issueId, agentId: entry.agentId, runId: entry.sourceRunId,
          previousStatus: "in_progress", workflowRunId: entry.workflowRunId,
          workflowStepRunId: entry.workflowStepRunId, stepId: entry.stepId,
        });
        const { workflowService } = await import("./workflow/engine.js");
        await workflowService.syncRunStatusForIssue(deps.db, entry.issueId, "heartbeat_promotion");
      }
    } catch (err) {
      deps.logger.warn({ err, issueId: entry.issueId }, "workflow verdict re-request fallback failed");
    }
  }
}

/** [S1-7 Spec 3·4·6] terminalSource 드레인의 재확인 의무 처리 — 웨이크가 배달 불가면 오늘의 차단으로 폴백. */
export async function drainWorkflowVerdictRerequestObligation(
  deps: { db: Db; enqueueWakeup: (agentId: string, opts?: WakeupOptions) => Promise<unknown>; logger: ReleasePostTransactionLogger },
  source: TerminalReleaseManifest["source"],
  action: { readonly companyId: string; readonly issueId: string; readonly agentId: string;
    readonly missionId: string | null; readonly attempt: number; readonly requiredAction: string },
): Promise<{ kind: "ready" } | { kind: "held"; reason: string }> {
  const verdictKey = workflowVerdictRerequestWakeKey({
    issueId: source.issueId, workflowStepRunId: source.workflowStepRunId, generation: source.executionGeneration,
  });
  const existing = await deps.db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, source.companyId), eq(agentWakeupRequests.idempotencyKey, verdictKey),
  ));
  const verdictAlreadyArrived = await hasWorkflowValidationVerdictEvent(deps.db, {
    companyId: source.companyId, issueId: source.issueId,
    workflowStepRunId: source.workflowStepRunId, generation: source.executionGeneration,
  });
  if (existing.length === 0 && !verdictAlreadyArrived) {
    try {
      await deps.enqueueWakeup(source.agentId, {
        reason: "missing_evidence_redispatch",
        triggerDetail: "official validation verdict missing after successful run",
        contextSnapshot: {
          issueId: source.issueId,
          ...(source.missionId ? { missionId: source.missionId } : {}),
          requiredAction: action.requiredAction,
          attempt: action.attempt,
        },
        source: "on_demand",
        requestedByActorType: "system",
        requestedByActorId: "heartbeat",
        idempotencyKey: verdictKey,
      });
    } catch (err) {
      deps.logger.warn({ err, issueId: source.issueId }, "workflow verdict re-request wakeup failed");
    }
  }
  const fallback = await shouldApplyWorkflowVerdictRerequestFallback(deps.db, {
    companyId: source.companyId, issueId: source.issueId, workflowStepRunId: source.workflowStepRunId,
    generation: source.executionGeneration, sourceRunId: source.heartbeatRunId,
    verdictKey, countDeferred: true,
  });
  if (!fallback) return { kind: "ready" };
  await writeMissingWorkflowValidationVerdictBlock(deps.db, {
    companyId: source.companyId, issueId: source.issueId, agentId: source.agentId, runId: source.heartbeatRunId,
    previousStatus: "in_progress", workflowRunId: source.workflowRunId,
    workflowStepRunId: source.workflowStepRunId, stepId: source.stepId,
  });
  const { workflowService } = await import("./workflow/engine.js");
  await workflowService.syncRunStatusForIssue(deps.db, source.issueId, "heartbeat_promotion");
  return { kind: "held", reason: "terminal_verdict_rerequest_fallback_blocked" };
}


type ReleasePostTransactionLogger = typeof import("../middleware/logger.js").logger;
type EnsureMissionOwnerActionForRequestChanges = ReturnType<typeof createRequestChangesOwnerAction>;
type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

type PostTransactionUnblockCompletion = { issueId: string; companyId: string; agentId: string | null };
type PostTransactionDelegatedArtifactHandback = {
  childIssueId: string;
  childWorkProductId: string;
  sourceRunId: string;
};

export const MISSING_EVIDENCE_REDISPATCH_BUDGET = 2;
export const MISSING_EVIDENCE_REQUIRED_ACTION = "register the required work product via the official Workflow API and call workflow/complete";

export function createReleasePostTransactionQueues() {
  const postTransactionWorkflowIssueSyncIssueIds = new Set<string>();
  const queuePostTransactionWorkflowIssueSync = (issueId: string | null | undefined) => {
    if (issueId) postTransactionWorkflowIssueSyncIssueIds.add(issueId);
  };
  // [GAZ-315] mission_main_executor_unblock 은 raw tx.update(done) auto-complete 로 닫히면
  //   assertCanCompleteOwnerActionWithHandback 가 우회된다. checkout 필드는 tx 내에서 정리하되
  //   done 전환은 post-tx completeUnblockActionWithSourceHandback(issueService.update → guard) 에게
  //   넘긴다. owner-recovery happy path 는 유지된다(report 기록 → guard 통과 → done).
  const postTransactionUnblockCompletions: PostTransactionUnblockCompletion[] = [];
  const queuePostTransactionUnblockCompletion = (entry: PostTransactionUnblockCompletion) => {
    postTransactionUnblockCompletions.push(entry);
  };
  const postTransactionDelegatedArtifactHandbacks: PostTransactionDelegatedArtifactHandback[] = [];
  // [slice-4 closeout evidence gate] post-tx bounded re-dispatch / exception card for runs that
  //   succeeded without the completion evidence their issue contract requires. Budget-capped:
  //   attempts 1..MISSING_EVIDENCE_REDISPATCH_BUDGET re-dispatch (when no live wake coverage),
  //   beyond that a single operator_decisions exception card (requestKey missing-evidence:<issueId>).
  //   [S1-7] workflow verdict 재확인 항목은 같은 큐에 실리지만 고유 멱등 키와 배달 검증을
  //   갖는다(flushWorkflowVerdictRerequestEntries).
  const postTransactionMissingEvidenceRedispatches: Array<MissingEvidenceCardEntry | WorkflowVerdictRerequestEntry> = [];
  const postTransactionWorkProductRegistrationRetries: WorkProductRegistrationRetryEntry[] = [];

  return {
    postTransactionWorkflowIssueSyncIssueIds,
    queuePostTransactionWorkflowIssueSync,
    postTransactionUnblockCompletions,
    queuePostTransactionUnblockCompletion,
    postTransactionDelegatedArtifactHandbacks,
    postTransactionMissingEvidenceRedispatches,
    postTransactionWorkProductRegistrationRetries,
  };
}

export type ReleasePostTransactionQueues = ReturnType<typeof createReleasePostTransactionQueues>;

export type ReleasePostTransactionFlushDeps = {
  db: Db;
  logger: ReleasePostTransactionLogger;
  enqueueWakeup: (agentId: string, opts?: WakeupOptions) => Promise<unknown>;
  startNextQueuedRunForAgent: (agentId: string) => Promise<unknown>;
  publishQueuedRun: (run: HeartbeatRun) => void;
  deliverStoredQaCorrectionWake: (
    wakeupRequestId: string,
    transactionProfile: "public_callback" | "recovery_skip_locked",
    resumeQueue: boolean,
  ) => Promise<void>;
  ensureMissionOwnerActionForRequestChanges: EnsureMissionOwnerActionForRequestChanges;
};

export async function flushReleasePostTransactionFollowUps(
  deps: ReleasePostTransactionFlushDeps,
  input: {
    transactionResult: unknown;
    queues: ReleasePostTransactionQueues;
    skipLocked?: boolean;
    resumeQueue?: boolean;
  },
): Promise<void> {
  const {
    db,
    logger,
    enqueueWakeup,
    startNextQueuedRunForAgent,
    publishQueuedRun,
    deliverStoredQaCorrectionWake,
    ensureMissionOwnerActionForRequestChanges,
  } = deps;
  const {
    postTransactionWorkflowIssueSyncIssueIds,
    postTransactionUnblockCompletions,
    postTransactionDelegatedArtifactHandbacks,
    postTransactionMissingEvidenceRedispatches,
    postTransactionWorkProductRegistrationRetries,
  } = input.queues;
  const { transactionResult } = input;

  const transactionObject =
    !!transactionResult && typeof transactionResult === "object" ? transactionResult : null;
  const transactionRecord = transactionObject as Record<string, unknown> | null;
  type PostTransactionRequestChangesOwnerAction =
    Parameters<typeof ensureMissionOwnerActionForRequestChanges>[0];
  const hasPostTransactionRequestChangesOwnerAction =
    !!transactionObject && "postTransactionRequestChangesOwnerAction" in transactionObject;
  const postTransactionRequestChangesOwnerAction = hasPostTransactionRequestChangesOwnerAction
    ? transactionRecord?.postTransactionRequestChangesOwnerAction as PostTransactionRequestChangesOwnerAction
    : null;
  // [structured plan-decision authority] comment-driven postTransactionMissionOwnerPlanDecision
  //   / recordMissionOwnerPlanDecisionAfterComment was intentionally removed (655e889). Do not
  //   restore NL comment parsing as plan-decision control-plane authority.
  const hasPromotedRunField = !!transactionObject && "promotedRun" in transactionObject;
  let promotedRun = (
    hasPromotedRunField || hasPostTransactionRequestChangesOwnerAction
      ? transactionRecord?.promotedRun
      : transactionResult
  ) as typeof heartbeatRuns.$inferSelect | null | undefined;

  if (postTransactionRequestChangesOwnerAction) {
    await ensureMissionOwnerActionForRequestChanges(postTransactionRequestChangesOwnerAction);
  }

  if (postTransactionWorkflowIssueSyncIssueIds.size > 0) {
    const { workflowService } = await import("./workflow/engine.js");
    for (const issueId of postTransactionWorkflowIssueSyncIssueIds) {
      await workflowService.syncRunStatusForIssue(db, issueId, "heartbeat_promotion");
    }
  }

  // [GAZ-315] flush deferred unblock closeout through the guarded handback route. This writes the
  //   validated report (+ native dispatch / Oversight handoff as applicable) and sets done via
  //   issueService.update → assertCanCompleteOwnerActionWithHandback fires. Happy path preserved.
  if (postTransactionUnblockCompletions.length > 0) {
    const { completeUnblockActionWithSourceHandback } = await import("./missions/owner-action-completion.js");
    for (const entry of postTransactionUnblockCompletions) {
      await completeUnblockActionWithSourceHandback(db, {
        unblockIssueId: entry.issueId,
        companyId: entry.companyId,
        actor: { agentId: entry.agentId },
        workflowSyncSource: "heartbeat_promotion",
      }).catch((err: unknown) => {
        logger.warn({ err, issueId: entry.issueId }, "failed to close mission_main_executor_unblock via handback guard");
      });
    }
  }

  // [slice-4 closeout evidence gate] Bounded post-tx follow-up for successful runs that registered
  //   none of the required completion evidence. Within budget: re-dispatch once via enqueueWakeup
  //   when no live wake coverage exists for the issue. Beyond budget: raise ONE operator_decisions
  //   exception card (idempotent requestKey); card failure must never break closeout.
  if (postTransactionWorkProductRegistrationRetries.length > 0) {
    await flushWorkProductRegistrationRetries(db, enqueueWakeup, postTransactionWorkProductRegistrationRetries);
  }

  if (postTransactionMissingEvidenceRedispatches.length > 0) {
    const verdictRerequestEntries = postTransactionMissingEvidenceRedispatches.filter(isWorkflowVerdictRerequestEntry);
    if (verdictRerequestEntries.length > 0) {
      await flushWorkflowVerdictRerequestEntries({ db, enqueueWakeup, logger }, verdictRerequestEntries);
    }
    const { hasLiveWakeCoverage } = await import("./missions/qa-rework-cap-oversight-wake.js");
    for (const entry of postTransactionMissingEvidenceRedispatches) {
      if (isWorkflowVerdictRerequestEntry(entry)) continue;
      try {
        if (entry.attempt > MISSING_EVIDENCE_REDISPATCH_BUDGET) {
          const outcome = await insertMissingEvidenceOperatorCard(db, entry);
          if (outcome === "replayed") {
            logger.info({ issueId: entry.issueId }, "missing-evidence exception card already exists; skipped");
          }
        } else {
          const covered = await hasLiveWakeCoverage(db, entry.companyId, entry.issueId);
          if (!covered) {
            await enqueueWakeup(entry.agentId, {
              reason: "missing_evidence_redispatch",
              triggerDetail: "closeout evidence missing after successful run",
              contextSnapshot: {
                issueId: entry.issueId,
                ...(entry.missionId ? { missionId: entry.missionId } : {}),
                requiredAction: entry.requiredAction,
                attempt: entry.attempt,
              },
              source: "on_demand",
              requestedByActorType: "system",
              requestedByActorId: "heartbeat",
              idempotencyKey: `missing-evidence-redispatch:${entry.issueId}:${entry.attempt}`,
            });
          }
        }
      } catch (err) {
        if (!isMissionTerminalOperatorDecisionRejection(err)) {
          logger.warn({ err, ...entry }, "missing-evidence closeout follow-up failed");
        }
      }
    }
  }

  for (const delegatedHandback of postTransactionDelegatedArtifactHandbacks) {
    await handleDelegatedArtifactHandback({
      db,
      heartbeat: { wakeup: enqueueWakeup },
      childIssueId: delegatedHandback.childIssueId,
      childWorkProductId: delegatedHandback.childWorkProductId,
      sourceRunId: delegatedHandback.sourceRunId,
      requestedByActorType: "system",
      requestedByActorId: "heartbeat",
    }).catch((err: unknown) => {
      logger.warn(
        {
          err,
          childIssueId: delegatedHandback.childIssueId,
          childWorkProductId: delegatedHandback.childWorkProductId,
        },
        "failed to hand back delegated artifact to parent workflow issue",
      );
    });
  }

  if (transactionObject && "correctionCandidate" in transactionObject) {
    return deliverStoredQaCorrectionWake(
      (transactionRecord!.correctionCandidate as { wakeupRequestId: string }).wakeupRequestId,
      input.skipLocked === true ? "recovery_skip_locked" : "public_callback",
      input.resumeQueue !== false,
    );
  }
  if (transactionObject && "operatorDeferredAgentId" in transactionObject) {
    if (input.resumeQueue !== false) await startNextQueuedRunForAgent(String(transactionRecord!.operatorDeferredAgentId));
    return;
  }
  if (!promotedRun) return;
  publishQueuedRun(promotedRun);

  if (input.resumeQueue !== false) await startNextQueuedRunForAgent(promotedRun.agentId);
}
