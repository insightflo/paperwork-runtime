// [purpose] First structured QA rejection handoff into the structured exception huddle.
//   Loads owner/producer/validator identity and active producer work-product refs,
//   applies the open/timed_out reopen guard, and only then invokes the QA huddle hook.
// [authority] Uses durable workflow rows and structured verdict findings only; comments,
//   stdout, stderr, and prose are never execution authority.

import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues, missions, workflowTransitionEvents } from "@paperclipai/db";
import type { WorkflowVerdictFinding } from "@paperclipai/shared";
import {
  maybeConveneQaFailureHuddle,
  type MaybeConveneQaFailureHuddleResult,
} from "../../missions/exception-huddle-qa-hook.js";
import { listMissionExceptionHuddles } from "../../missions/exception-huddle-queries.js";
import { evaluateExceptionHuddleReopenGuard } from "../../missions/exception-huddle-reopen-guard.js";
import { withExceptionHuddleConveneTransaction } from "../../missions/exception-huddle-convene-lock.js";
import { loadProducerOwnReworkContext } from "./rework-producer-context.js";
import {
  buildQaSourceDefectCardRequestKey,
  ensureQaSourceDefectOwnerCard,
  type QaSourceDefectCardQaRef,
} from "../qa-source-defect-owner-card.js";

const MAX_FAILURE_SUMMARY_CHARS = 2000;
const MAX_FINDING_SUMMARY_CHARS = 240;

export function isExceptionHuddleLiveHandoffEnabled(): boolean {
  return process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF?.trim() === "1";
}

function standardFlowFallback(reason: string): QaFailureHuddleHandoffResult {
  const eligibility = {
    eligible: false as const,
    category: "unknown_non_collaborative" as const,
    recommendedRoute: "operator_escalation" as const,
    reason,
  };
  return { action: "fallback_standard_flow", skipUnblockIssue: false, eligibility };
}

interface RunRef { readonly id: string; readonly companyId: string; readonly missionId?: string | null }
export interface QaFailureHuddleRejectedQaRef { readonly qaStepId: string; readonly qaIssueId: string | null }
export interface QaSourceDefectRejectedQa extends QaFailureHuddleRejectedQaRef {
  readonly findings: readonly WorkflowVerdictFinding[] | null;
  readonly promotedFindingIds: readonly string[];
}

export interface QaFailureHuddleHandoffInput {
  readonly db: Db;
  readonly run: RunRef;
  readonly producerStepId: string;
  readonly producerIssueId: string | null;
  readonly iteration: number;
  readonly findings: readonly WorkflowVerdictFinding[];
  readonly rejectedQas: readonly QaFailureHuddleRejectedQaRef[];
}

export type QaFailureHuddleHandoffResult = MaybeConveneQaFailureHuddleResult | {
  readonly action: "active_huddle_present";
  readonly reason: "duplicate_active_huddle";
  readonly skipUnblockIssue: true;
  readonly existingThreadId: string;
  readonly existingChannelId: string;
  readonly existingStatus: "open" | "timed_out";
};

function compactText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars);
}

export function renderQaFailureHuddleSummary(input: {
  readonly producerStepId: string;
  readonly iteration: number;
  readonly findings: readonly WorkflowVerdictFinding[];
}): string {
  const findings = [...input.findings].sort((left, right) =>
    left.id.localeCompare(right.id) || left.layer.localeCompare(right.layer),
  );
  const lines = [
    `producerStepId=${input.producerStepId}`,
    `producerIteration=${input.iteration}`,
    `structuredFindingCount=${findings.length}`,
  ];
  for (const finding of findings) {
    lines.push(`- id=${finding.id} layer=${finding.layer} summary=${compactText(finding.summary, MAX_FINDING_SUMMARY_CHARS)}`);
  }
  return lines.join("\n").slice(0, MAX_FAILURE_SUMMARY_CHARS);
}

async function loadOwnerAgentId(db: Db, companyId: string, missionId: string): Promise<string | null> {
  const [mission] = await db
    .select({ ownerAgentId: missions.ownerAgentId })
    .from(missions)
    .where(and(eq(missions.id, missionId), eq(missions.companyId, companyId)))
    .limit(1);
  return mission?.ownerAgentId ?? null;
}

async function loadProducerAgentId(db: Db, companyId: string, missionId: string, issueId: string | null): Promise<string | null> {
  if (!issueId) return null;
  const [issue] = await db
    .select({ assigneeAgentId: issues.assigneeAgentId })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId), eq(issues.missionId, missionId)))
    .limit(1);
  return issue?.assigneeAgentId ?? null;
}

async function loadSingleValidatorAgentId(input: {
  readonly db: Db;
  readonly companyId: string;
  readonly missionId: string;
  readonly rejectedQas: readonly QaFailureHuddleRejectedQaRef[];
}): Promise<string | null> {
  if (input.rejectedQas.length === 0 || input.rejectedQas.some((qa) => !qa.qaIssueId)) return null;
  const qaIssueIds = [...new Set(input.rejectedQas.map((qa) => qa.qaIssueId!))];
  if (qaIssueIds.length === 0) return null;
  const rows = await input.db
    .select({ id: issues.id, assigneeAgentId: issues.assigneeAgentId })
    .from(issues)
    .where(and(
      inArray(issues.id, qaIssueIds),
      eq(issues.companyId, input.companyId),
      eq(issues.missionId, input.missionId),
    ));
  if (rows.length !== qaIssueIds.length) return null;
  const assignees = new Set(rows.map((row) => row.assigneeAgentId).filter((id): id is string => typeof id === "string" && id.length > 0));
  return assignees.size === 1 ? [...assignees][0]! : null;
}

async function loadWorkProductLinks(input: QaFailureHuddleHandoffInput, missionId: string): Promise<string[]> {
  const context = await loadProducerOwnReworkContext({
    db: input.db,
    companyId: input.run.companyId,
    missionId,
    workflowRunId: input.run.id,
    producerStepId: input.producerStepId,
    producerIssueId: input.producerIssueId,
  });
  return context.workProducts.map((product) => product.ref);
}

function duplicateActiveHuddleResult(decision: Extract<ReturnType<typeof evaluateExceptionHuddleReopenGuard>, { allowed: false }>): QaFailureHuddleHandoffResult {
  return {
    action: "active_huddle_present",
    reason: "duplicate_active_huddle",
    skipUnblockIssue: true,
    existingThreadId: decision.existingThreadId,
    existingChannelId: decision.existingChannelId,
    existingStatus: decision.existingStatus,
  };
}

export async function attemptQaFailureHuddleHandoff(
  input: QaFailureHuddleHandoffInput,
): Promise<QaFailureHuddleHandoffResult> {
  if (!isExceptionHuddleLiveHandoffEnabled()) return standardFlowFallback("huddle_live_handoff_disabled");
  const missionId = input.run.missionId ?? null;
  if (!missionId) return standardFlowFallback("missing_mission_scope");

  return withExceptionHuddleConveneTransaction(input.db, {
    companyId: input.run.companyId,
    missionId,
    workflowRunId: input.run.id,
    sourceStepId: input.producerStepId,
  }, async (tx) => {
    const txDb = tx as unknown as Db;
    const snapshots = await listMissionExceptionHuddles(txDb, {
      companyId: input.run.companyId,
      missionId,
      limit: 100,
    });
    const reopenDecision = evaluateExceptionHuddleReopenGuard(
      { missionId, workflowRunId: input.run.id, sourceStepId: input.producerStepId },
      snapshots.items.map((item) => ({ threadId: item.threadId, channelId: item.channelId, huddle: item.huddle })));
    if (!reopenDecision.allowed) return duplicateActiveHuddleResult(reopenDecision);

    const [ownerAgentId, producerAgentId, validatorAgentId, workProductLinks] = await Promise.all([
      loadOwnerAgentId(txDb, input.run.companyId, missionId),
      loadProducerAgentId(txDb, input.run.companyId, missionId, input.producerIssueId),
      loadSingleValidatorAgentId({
        db: txDb,
        companyId: input.run.companyId,
        missionId,
        rejectedQas: input.rejectedQas,
      }),
      loadWorkProductLinks({ ...input, db: txDb }, missionId),
    ]);

    return maybeConveneQaFailureHuddle({
      companyId: input.run.companyId, missionId, workflowRunId: input.run.id,
      sourceStepId: input.producerStepId,
      sourceIssueId: input.producerIssueId,
      ownerAgentId,
      producerAgentId,
      validatorAgentId,
      verdict: "REQUEST_CHANGES",
      errorCode: null,
      errorSummary: null,
      failureKind: "qa_rejection",
      qaFailureCount: input.iteration + 1,
      workProductLinks,
      failureSummary: renderQaFailureHuddleSummary({
        producerStepId: input.producerStepId,
        iteration: input.iteration,
        findings: input.findings,
      }),
    }, { db: txDb });
  });
}

/**
 * [qa defect layer — 즉시 오너 에스컬레이션] findings 전부 source_data 인 generation 은 생산자 리셋/한도
 *   소모 없이 오너 카드로 즉시 넘긴다. 카드는 operator_decisions(기존 시스템)에 행만 추가하며, 해결 체인
 *   (continuation worker → owner wake → mission_owner_decision API)은 기존 것을 재사용한다(규칙 7).
 *   mission/oversight 이슈가 없거나 카드 확보에 실패하면(conflict/failed) false 를 반환 —
 *   caller 는 기존 재작업 경로로 fail-closed 한다.
 */
export async function escalateQaSourceDefectToOwner(input: {
  readonly db: Db;
  readonly run: RunRef;
  readonly producerStepId: string;
  readonly producerIssueId: string | null;
  readonly iteration: number;
  readonly maxIterations: number;
  readonly rejectedQas: readonly QaSourceDefectRejectedQa[];
  /** 라우팅 결과 — source_only: 리셋 대체 즉시 에스컬레이션, mixed: 기존 재작업과 병행 카드. */
  readonly route: "source_only" | "mixed";
}): Promise<boolean> {
  const { db, run } = input;
  if (!run.missionId) return false;

  const qaRefs: QaSourceDefectCardQaRef[] = input.rejectedQas.map((qa) => ({
    qaStepId: qa.qaStepId,
    qaIssueId: qa.qaIssueId,
  }));
  const findings = input.rejectedQas.flatMap((qa) => qa.findings ?? []);
  const requestKey = buildQaSourceDefectCardRequestKey({
    workflowRunId: run.id,
    producerStepId: input.producerStepId,
    iteration: input.iteration,
  });

  // 1) durable routing evidence — 왜 이 generation 에 오너 카드가 떴는지의 DB 기록(규칙 8).
  await db.insert(workflowTransitionEvents).values({
    companyId: run.companyId,
    missionId: run.missionId,
    workflowRunId: run.id,
    eventType: "qa_source_defect_routed",
    layer: "workflow_validation",
    decision: input.route === "source_only" ? "owner_escalation" : "rework_with_card",
    reason: "qa_defect_layer_routing",
    reasonCode: "qa_defect_layer_routing",
    idempotencyKey: `qa-source-defect-routed:${run.companyId}:${run.id}:${input.producerStepId}:${input.iteration}`,
    payload: {
      kind: "qa_source_defect_routed",
      route: input.route,
      producerStepId: input.producerStepId,
      iteration: input.iteration,
      maxIterations: input.maxIterations,
      findings,
      // [qa layer feedback loop] 재발 승격 근거(감사/표시 전용) — findings 는 선언 계층 원본 그대로.
      promotedFindingIds: input.rejectedQas.flatMap((qa) => qa.promotedFindingIds),
      qaRefs,
      cardRequestKey: requestKey,
    },
  }).onConflictDoNothing();

  // continuation wake 대상: mission owner agent 가 assignee 인 oversight 이슈(기존 감독이 유지하는 상시 이슈).
  const [oversight] = await db
    .select({ id: issues.id })
    .from(issues)
    .where(and(
      eq(issues.companyId, run.companyId),
      eq(issues.missionId, run.missionId),
      eq(issues.originKind, "mission_main_executor_oversight"),
    ))
    .limit(1);
  if (!oversight) return false;

  // 2) interactive owner card — requestKey 멱등(회사+키 unique). 카드 확보 실패(conflict/failed)면
  //   에스컬레이션 성공이 아니다: false 를 반환해 caller 가 기존 재작업 경로로 fail-closed 한다.
  //   라우팅 사실(1)은 어느 경우든 남는다(감사). created/replayed 만 카드 존재를 보증한다.
  const card = await ensureQaSourceDefectOwnerCard({
    db,
    companyId: run.companyId,
    missionId: run.missionId,
    workflowRunId: run.id,
    producerStepId: input.producerStepId,
    iteration: input.iteration,
    maxIterations: input.maxIterations,
    findings,
    qaRefs,
    linkIssueId: oversight.id,
  });
  return card.outcome === "created" || card.outcome === "replayed";
}
