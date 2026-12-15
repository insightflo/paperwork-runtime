// server/src/services/workflow/harness-g2-live-handlers.ts
// Live S2b handlers: bounded recovery analysis, then idempotent human escalation.
import { is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperwork/db";
import { workflowTransitionEvents } from "@paperwork/db";
import { logger } from "../../middleware/logger.js";
import { isMissionTerminalOperatorDecisionRejection } from "../missions/operator-decision-mission-scope.js";
import { operatorDecisionWriteService } from "../operator-decisions-write.js";
import { runRecoveryAnalysis } from "../recovery/recovery-analyst-run.js";
import { lookupRecoveryRisk } from "../recovery/recovery-risk-table.js";
import type {
  HarnessG2AdvisorCheckpoint, HarnessG2EscalationContext, HarnessG2EscalationHandler,
  HarnessG2RedesignContext, HarnessG2RedesignHandler,
} from "./harness-g2-gate.js";

type RecoveryAnalystDeps = NonNullable<Parameters<typeof runRecoveryAnalysis>[2]>;

export const DEFAULT_G2_REDESIGN_TIMEOUT_MS = 15_000;
export const DEFAULT_G2_CHECKPOINT_TTL_MS = 15 * 60 * 1_000;
export const G2_AUTO_RETRY_ALLOWED_ACTIONS = new Set(["retry_source_issue"]);
export const HARNESS_G2_ESCALATION_SOURCE_TYPE = "workflow_harness_g2_escalation" as const;
export const HARNESS_G2_SYSTEM_ACTOR = { type: "user", id: "system:harness-g2-advisor" } as const;
export type HarnessG2RedesignRunnerOptions = { timeoutMs?: number; checkpointTtlMs?: number; analystDeps?: RecoveryAnalystDeps };

function boundedTimeoutMs(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
}

function checkpoint(
  ctx: HarnessG2RedesignContext,
  verdict: HarnessG2AdvisorCheckpoint["verdict"],
  ttlMs: number,
): HarnessG2AdvisorCheckpoint {
  return {
    schemaVersion: 1, companyId: ctx.companyId, runId: ctx.runId, stepId: ctx.stepId, gate: "g2",
    verdict, issuedAt: ctx.nowMs, expiresAt: ctx.nowMs + ttlMs,
  };
}

function result(
  ctx: HarnessG2RedesignContext,
  verdict: HarnessG2AdvisorCheckpoint["verdict"],
  ttlMs: number,
  analysisId?: string | null,
) {
  return { checkpoint: checkpoint(ctx, verdict, ttlMs), analysisId: analysisId ?? null };
}

function timeoutFetch(baseFetch: typeof fetch, timeoutMs: number): typeof fetch {
  return (input, init) => {
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    return baseFetch(input, { ...init, signal });
  };
}

async function runBoundedAnalysis(
  db: Db,
  ctx: HarnessG2RedesignContext,
  deps: RecoveryAnalystDeps,
  timeoutMs: number,
) {
  const analysis = runRecoveryAnalysis(db, {
    companyId: ctx.companyId,
    missionId: ctx.missionId ?? "",
    workflowRunId: ctx.runId,
    stepRunId: ctx.stepRunId,
    stepId: ctx.stepId,
    errorCode: ctx.errorCode ?? undefined,
    resourceRef: ctx.failureSignature ?? undefined,
  }, deps);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("g2_recovery_analysis_timeout")), timeoutMs);
  });
  try {
    return await Promise.race([analysis, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createDefaultHarnessG2RedesignHandler(
  db: Db,
  opts: HarnessG2RedesignRunnerOptions = {},
): HarnessG2RedesignHandler {
  const timeoutMs = boundedTimeoutMs(opts.timeoutMs, DEFAULT_G2_REDESIGN_TIMEOUT_MS);
  const ttlMs = boundedTimeoutMs(opts.checkpointTtlMs, DEFAULT_G2_CHECKPOINT_TTL_MS);
  return async (ctx) => {
    if (is(db, PgTransaction)) {
      return result(ctx, { decision: "challenge", reason: "g2_redesign_skipped_inside_transaction" }, ttlMs);
    }
    if (!ctx.missionId) {
      return result(ctx, { decision: "challenge", reason: "g2_missing_mission_context" }, ttlMs);
    }
    const baseFetch = opts.analystDeps?.fetchImpl ?? fetch;
    const deps: RecoveryAnalystDeps = {
      ...opts.analystDeps,
      shadow: false,
      fetchImpl: timeoutFetch(baseFetch, timeoutMs),
    };
    let analysis: Awaited<ReturnType<typeof runRecoveryAnalysis>>;
    try {
      analysis = await runBoundedAnalysis(db, ctx, deps, timeoutMs);
    } catch {
      return result(ctx, { decision: "challenge", reason: "g2_redesign_runner_error" }, ttlMs);
    }
    if (analysis.status !== "completed" || !Array.isArray(analysis.options) || analysis.options.length === 0) {
      return result(ctx, {
        decision: "challenge",
        reason: `g2_recovery_analysis_${analysis.status}`,
      }, ttlMs, analysis.analysisId ?? null);
    }
    const primary = analysis.options[0];
    const risk = lookupRecoveryRisk(primary.action.type);
    const automaticRetryAllowed = G2_AUTO_RETRY_ALLOWED_ACTIONS.has(primary.action.type)
      && risk.status === "registered"
      && risk.riskClass === "low"
      && risk.executor === "system"
      && risk.approver === "policy"
      && primary.risk === "low"
      && primary.executor === "system"
      && !primary.needsHuman;
    if (automaticRetryAllowed) {
      return result(ctx, { decision: "pass" }, ttlMs, analysis.analysisId ?? null);
    }
    return result(ctx, {
      decision: "challenge",
      reason: `g2_action_requires_non_retry_intervention:${primary.action.type}`,
    }, ttlMs, analysis.analysisId ?? null);
  };
}

const safeToken = (value: string | null, fallback: string): string => {
  const cleaned = (value ?? "").replace(/[\x00-\x1F\x7F]/g, " ").replace(/\s+/g, " ").trim();
  return (cleaned || fallback).slice(0, 160);
};

function escalationRequestKey(ctx: HarnessG2EscalationContext): string {
  const signature = ctx.failureSignature ?? "no-sig";
  return `g2:${ctx.runId}:${ctx.stepRunId}:g${ctx.executionGeneration}:${signature}`;
}

function definition(ctx: HarnessG2EscalationContext) {
  const runHref = `/workflows/${ctx.runId}`;
  return {
    options: [
      {
        id: "acknowledge_manual_fix",
        label: "수동 복구 후 확인",
        description: "운영자가 원인을 수동으로 수정했거나 안전한 재시도 경로를 확인했음을 기록합니다.",
        facts: [
          { label: "G2 차단 사유", value: safeToken(ctx.reason, "unknown"), status: "known" as const },
          { label: "실패 서명", value: safeToken(ctx.failureSignature, "없음"), status: "known" as const },
        ],
        evidenceRefs: [{ label: "실패한 워크플로 실행", href: runHref }],
      },
      {
        id: "acknowledge_abort_or_skip",
        label: "중단 또는 건너뛰기로 정리",
        description: "자동 재시도를 계속 막고 미션 중단·범위 조정·수동 건너뛰기 중 하나를 운영자가 결정합니다.",
        facts: [{ label: "자동 재시도", value: "중단됨", status: "known" as const }],
        evidenceRefs: [{ label: "실패한 워크플로 실행", href: runHref }],
      },
    ],
    actions: [
      { id: "submit", label: "결정 기록", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true },
      { id: "hold", label: "보류", outcome: "hold" as const, tone: "neutral" as const, requiresSelection: false },
    ],
    selection: { min: 1, max: 1 },
    comment: { mode: "optional" as const, label: "운영 메모", placeholder: "수동 조치 내용이나 다음 지시를 기록합니다", maxLength: 1_000 },
    approvedScope: ["operator_decision.resolve"],
    forbiddenScope: ["auto_retry", "workflow_auto_redesign", "automatic_execution"],
    humanReview: {
      schemaVersion: "human-review-v1" as const,
      symptom: "같은 원인 실패가 반복되어 g2 자동 복구가 중단되었습니다.",
      decisionSubject: "g2 자동 재시도 중단 후 수동 복구 방향 결정",
      evidence: [{ label: "실패한 워크플로 실행", href: runHref, location: `run ${ctx.runId} / step ${ctx.stepId}`, description: null }],
      interpretation: `결정적 g2 게이트가 ${safeToken(ctx.reason, "unknown")} 사유로 자동 재시도를 허용하지 않았습니다. 실패 서명 ${safeToken(ctx.failureSignature, "없음")} 범위에서 사람의 판단이 필요합니다.`,
      impact: {
        ifApproved: "선택한 수동 복구 방향만 기록되며 자동 실행은 발생하지 않습니다.",
        ifRejected: "워크플로는 자동 재시도 없이 실패 상태로 유지됩니다.",
        ifWrong: "원인을 해소하지 않은 채 수동 재시도하면 같은 실패가 반복될 수 있습니다.",
      },
      unresolvedFacts: [],
      questions: ["원인이 이미 수동으로 해소되었는가, 아니면 미션 중단·범위 조정이 필요한가?"],
      recommendedNextStep: "실패한 실행과 로그를 확인한 뒤 수동 수정 또는 중단 여부를 결정하세요.",
      requiredReviewer: "human-operator",
    },
  };
}

async function writeAuditEvent(db: Db, ctx: HarnessG2EscalationContext, requestKey: string, decisionId: string | null, replayed: boolean) {
  try {
    await db.insert(workflowTransitionEvents).values({
      companyId: ctx.companyId,
      missionId: ctx.missionId,
      workflowRunId: ctx.runId,
      workflowStepRunId: ctx.stepRunId,
      issueId: ctx.issueId,
      executionGeneration: ctx.executionGeneration,
      eventType: "harness_g2_escalated",
      layer: "harness_g2",
      decision: "escalate",
      verdict: "challenge",
      reason: "workflow_harness_g2",
      reasonCode: ctx.reason,
      idempotencyKey: requestKey,
      payload: {
        schemaVersion: 1,
        requestKey,
        decisionId,
        replayed,
        workflowId: ctx.workflowId,
        failureSignature: ctx.failureSignature,
        errorCode: ctx.errorCode,
        analysisId: ctx.analysisId ?? null,
      },
    }).onConflictDoNothing();
  } catch (error) {
    logger.warn({ err: error, workflowRunId: ctx.runId, workflowStepRunId: ctx.stepRunId }, "harness g2 escalation audit event write failed");
  }
}

export function createDefaultHarnessG2EscalationHandler(db: Db): HarnessG2EscalationHandler {
  return async (ctx) => {
    const requestKey = escalationRequestKey(ctx);
    try {
      const created = await operatorDecisionWriteService(db).create(ctx.companyId, {
        schemaVersion: 1,
        requestKey,
        priority: "high",
        interactionType: "single_select",
        title: `G2 자동 복구 중단 — 사람 판단 필요 (${ctx.stepId})`,
        description: [
          "같은 원인 실패가 반복되어 결정적 g2 게이트가 자동 재시도를 중단했습니다.",
          `차단 사유: ${safeToken(ctx.reason, "unknown")}`,
          `실패 서명: ${safeToken(ctx.failureSignature, "없음")}`,
          `실행/스텝: ${ctx.runId} / ${ctx.stepRunId}`,
          "이 카드는 안내·판단 기록용이며 선택만으로 자동 실행을 허용하지 않습니다.",
        ].join("\n"),
        sourceType: HARNESS_G2_ESCALATION_SOURCE_TYPE,
        sourceId: requestKey,
        sourceContext: {
          missionId: ctx.missionId,
          workflowId: ctx.workflowId,
          workflowRunId: ctx.runId,
          artifactRefs: [],
          rootCause: `g2:${safeToken(ctx.reason, "unknown")}`,
          failureKey: ctx.failureSignature,
          targetSnapshot: {
            workflowRunId: ctx.runId,
            stepRunId: ctx.stepRunId,
            stepRunStatus: "failed",
            executionGeneration: ctx.executionGeneration,
            ...(ctx.issueId ? { issueId: ctx.issueId } : {}),
          },
        },
        definition: definition(ctx),
        issueId: ctx.issueId,
        continuationMode: "none",
      }, HARNESS_G2_SYSTEM_ACTOR);
      await writeAuditEvent(db, ctx, requestKey, created.decision.id, created.replayed);
      return { decisionId: created.decision.id };
    } catch (error) {
      if (isMissionTerminalOperatorDecisionRejection(error)) {
        logger.info({ workflowRunId: ctx.runId, workflowStepRunId: ctx.stepRunId }, "harness g2 escalation skipped for terminal mission");
        return { decisionId: null, skippedReason: "mission_terminal" };
      }
      throw error;
    }
  };
}
