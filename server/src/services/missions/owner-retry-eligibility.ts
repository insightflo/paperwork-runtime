// [목적] retry_source_issue 적용 가능성의 단일 판정기(P0-24). grace 선택기·적용 게이트·트랜잭션 적용
//   세 소비자가 이 predicate 하나를 공유한다 — 한쪽만 느슨/엄격하게 바꾸면 판정 발산(영구 미적용)이 재발한다.
import { and, desc, eq } from "drizzle-orm";
import { workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { resolveOwnerRetryKey } from "./mission-owner-retry-identity.js";
import { recordOwnerDecisionNotApplied } from "./mission-owner-dead-target-loop.js";
import {
  hasDispatchedRecoveryWakeup,
  hasRecoveryIdempotency,
  loadActiveWorkProductUpdatedAt,
} from "./supervision-support.js";

export async function hasFailedWorkflowRunEvidence(db: Db, companyId: string, sourceIssueId: string): Promise<boolean> {
  const [stepRun] = await db.select({ status: workflowStepRuns.status, workflowRunId: workflowStepRuns.workflowRunId })
    .from(workflowStepRuns).where(eq(workflowStepRuns.issueId, sourceIssueId))
    .orderBy(desc(workflowStepRuns.startedAt), desc(workflowStepRuns.completedAt)).limit(1);
  if (!stepRun || stepRun.status !== "completed") return false;
  const [run] = await db.select({ status: workflowRuns.status }).from(workflowRuns)
    .where(and(eq(workflowRuns.id, stepRun.workflowRunId), eq(workflowRuns.companyId, companyId))).limit(1);
  return Boolean(run && run.status === "failed");
}

export type SourceRetryEligibilityInput = { readonly status: string; readonly hasActiveHeartbeat: boolean; readonly hasFailedRun: boolean;
  readonly hasCorrectionEvidence: boolean; readonly priorRetryEvidence: boolean; readonly hasFailedWorkflowRun: boolean; readonly isProducerRework: boolean };

/** 적용 경로가 도달 가능한 상태만 true. false 이면 reason 은 적용 게이트의 정확한 거부 문구. */
export function sourceRetryEligibility(input: SourceRetryEligibilityInput): { eligible: boolean; reason: string | null } {
  if (input.status === "blocked") return { eligible: true, reason: null };
  if (input.isProducerRework && input.status === "done") return { eligible: true, reason: null };
  const staleQueueRetryable = (input.status === "todo" || input.status === "backlog")
    && !input.hasActiveHeartbeat
    && (input.hasFailedRun || input.hasFailedWorkflowRun || input.hasCorrectionEvidence || input.priorRetryEvidence);
  if (staleQueueRetryable) return { eligible: true, reason: null };
  return {
    eligible: false,
    reason: `canonical source issue is status=${input.status}, not blocked, or not a stale queue with failure, correction, or prior retry evidence`,
  };
}

/** grace 선택기용 증거 수집 + 판정(적용 경로와 같은 증거). */
export async function evaluateGraceRetryEligibility(db: Db, input: {
  readonly companyId: string; readonly missionId: string; readonly ownerActionIssueId: string;
  readonly sourceIssueId: string; readonly sourceStatus: string;
  readonly hasActiveHeartbeat: boolean; readonly hasFailedRun: boolean;
}): Promise<{ eligible: boolean; reason: string | null }> {
  const retryKey = await resolveOwnerRetryKey({
    db, companyId: input.companyId, missionId: input.missionId,
    ownerActionIssueId: input.ownerActionIssueId, sourceIssueId: input.sourceIssueId, decision: null,
  });
  const [wakeupRecorded, applyRecorded, correctionAt, hasFailedWorkflowRun] = await Promise.all([
    hasDispatchedRecoveryWakeup(db, input.companyId, retryKey),
    hasRecoveryIdempotency(db, input.companyId, `${retryKey}:apply`),
    loadActiveWorkProductUpdatedAt(db, input.companyId, input.sourceIssueId),
    hasFailedWorkflowRunEvidence(db, input.companyId, input.sourceIssueId),
  ]);
  return sourceRetryEligibility({
    status: input.sourceStatus,
    hasActiveHeartbeat: input.hasActiveHeartbeat,
    hasFailedRun: input.hasFailedRun,
    hasCorrectionEvidence: Boolean(correctionAt),
    priorRetryEvidence: wakeupRecorded || applyRecorded,
    hasFailedWorkflowRun,
    isProducerRework: false,
  });
}

type GraceSourceRun = { status: string; error: string | null; errorCode: string | null; exitCode: number | null };

/** grace 선택기 전용: 비적격이면 구조화 not_applied 마커(1틱 1행, decisionEventId "auto")를 남기고 사유를 반환. 적격이면 null. */
export async function evaluateAndRecordGraceIneligibility(db: Db, input: {
  readonly companyId: string; readonly missionId: string; readonly ownerActionIssueId: string;
  readonly sourceIssueId: string; readonly sourceStatus: string;
  readonly sourceRuns: ReadonlyArray<GraceSourceRun>; readonly occurredAt: Date;
}): Promise<string | null> {
  const eligibility = await evaluateGraceRetryEligibility(db, {
    companyId: input.companyId, missionId: input.missionId,
    ownerActionIssueId: input.ownerActionIssueId, sourceIssueId: input.sourceIssueId,
    sourceStatus: input.sourceStatus,
    hasActiveHeartbeat: input.sourceRuns.some((run) => run.status === "queued" || run.status === "running"),
    hasFailedRun: input.sourceRuns.some((run) => run.status === "failed" || run.status === "timed_out"
      || run.error || run.errorCode || (run.exitCode != null && run.exitCode !== 0)),
  });
  if (eligibility.eligible) return null;
  await recordOwnerDecisionNotApplied(db, {
    companyId: input.companyId, missionId: input.missionId, ownerActionIssueId: input.ownerActionIssueId,
    decision: "retry_source_issue", sourceIssueId: input.sourceIssueId,
    decisionEventId: "auto",
    reason: `${eligibility.reason}; sourceStatus=${input.sourceStatus}`,
    reasonCode: "source_not_retryable", occurredAt: input.occurredAt,
  });
  return eligibility.reason;
}
