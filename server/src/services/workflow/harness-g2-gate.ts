// server/src/services/workflow/harness-g2-gate.ts
// Deterministic g2 retry gate: one checkpoint-authorised redesign, then escalation.
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { workflowStepRuns } from "@paperwork/db";
import { evaluateAdvisorGateRequirement } from "./harness-watchdog.js";
import { planWorkflowStepDispatch } from "./harness-dispatch-policy.js";
import { verifyAdvisorGateCheckpoint } from "./harness-advisor-gate.js";
import {
  appendRetryAttempt, computeConsecutiveSameFailureStreak, extractRetryFailureDetails,
  isTransientNonCausalRetryClass, sanitizeErrorSummary,
  type WorkflowRetryAttemptSummary,
} from "./retry-metadata.js";
import {
  createDefaultHarnessG2EscalationHandler, createDefaultHarnessG2RedesignHandler, type HarnessG2RedesignRunnerOptions,
} from "./harness-g2-live-handlers.js";

type StepRun = typeof workflowStepRuns.$inferSelect;
export const HARNESS_G2_SCHEMA_VERSION = 1 as const;
export type HarnessG2AdvisorCheckpoint = {
  schemaVersion: 1; companyId: string; runId: string; stepId: string; gate: "g2";
  verdict: { decision: "pass" } | { decision: "challenge"; reason: string };
  issuedAt: number; expiresAt: number;
};
export type HarnessG2Status = "redesign_approved" | "escalated";
export type HarnessG2State = {
  schemaVersion: typeof HARNESS_G2_SCHEMA_VERSION; redesignAttempts: number; status: HarnessG2Status;
  failureSignature: string | null; scopedExecutionGeneration: number; scopedRetryCount: number;
  checkpoint: HarnessG2AdvisorCheckpoint | null; analysisId?: string | null;
  escalationDecisionId?: string | null; escalationReason?: string | null; updatedAt: string;
};
export type HarnessG2RedesignContext = {
  companyId: string; missionId: string | null; workflowId: string | null; runId: string; stepRunId: string; stepId: string;
  issueId: string | null; executionGeneration: number; retryCount: number; streak: number;
  failureSignature: string | null; errorCode: string | null; errorSummary: string; nowMs: number;
};
export type HarnessG2RedesignResult = { checkpoint: unknown; analysisId?: string | null };
export type HarnessG2EscalationContext = HarnessG2RedesignContext & { reason: string; analysisId?: string | null };
export type HarnessG2EscalationResult = { decisionId: string | null; skippedReason?: string };
export type HarnessG2RedesignHandler = (ctx: HarnessG2RedesignContext) => Promise<HarnessG2RedesignResult>;
export type HarnessG2EscalationHandler = (ctx: HarnessG2EscalationContext) => Promise<HarnessG2EscalationResult>;
export type HarnessG2Options = {
  redesignHandler?: HarnessG2RedesignHandler; escalationHandler?: HarnessG2EscalationHandler; now?: Date;
  /** Optional composition-root dependency. When provided, the default handlers are live S2b implementations. */
  db?: Db;
  redesignRunnerOptions?: HarnessG2RedesignRunnerOptions;
};
export type HarnessG2FailureProjection = {
  streak: number; excluded: boolean; isTransient: boolean; failureSignature: string | null;
  errorCode: string | null; errorSummary: string; currentAttempt: WorkflowRetryAttemptSummary;
};
export type HarnessG2GateDecision = {
  action: "allow_retry" | "allow_bounded_redesign_retry" | "escalate_needs_human" | "already_escalated";
  reason: string; streak: number; currentAttempt: WorkflowRetryAttemptSummary; nextG2State?: HarnessG2State;
};

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const textOrNull = (value: unknown): string | null => typeof value === "string" && value.trim() !== "" ? value : null;
const nonNegativeInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const structuralToken = (value: unknown): boolean => typeof value === "string" && value.startsWith("structural_gate_");

export function projectFailureStreak(stepRun: StepRun, nowIso: string): HarnessG2FailureProjection {
  const metadata = asRecord(stepRun.metadata);
  const priorAttempts = Array.isArray(metadata.workflowRetryAttempts) ? [...metadata.workflowRetryAttempts] : [];
  const toolError = asRecord(metadata.toolResult).error;
  const rawSummary = stepRun.lastDispatchErrorSummary ?? (typeof toolError === "string" ? toolError : null);
  const errorSummary = sanitizeErrorSummary(rawSummary);
  const details = extractRetryFailureDetails(metadata, rawSummary);
  const currentAttempt: WorkflowRetryAttemptSummary = {
    retryNumber: stepRun.retryCount, failedAt: stepRun.completedAt?.toISOString() ?? nowIso, errorSummary, ...details,
  };
  const common = {
    failureSignature: details.failureSignature ?? null, errorCode: details.errorCode ?? null,
    errorSummary: errorSummary ?? "", currentAttempt,
  };
  if (structuralToken(details.errorCode) || structuralToken(details.failureClass)) {
    return { streak: 0, excluded: true, isTransient: false, ...common };
  }
  if (isTransientNonCausalRetryClass(details.failureClass) || isTransientNonCausalRetryClass(details.errorCode)) {
    return { streak: 0, excluded: false, isTransient: true, ...common };
  }
  const last = priorAttempts.length > 0 ? asRecord(priorAttempts[priorAttempts.length - 1]) : null;
  const projected = last?.retryNumber === stepRun.retryCount
    ? priorAttempts
    : appendRetryAttempt(priorAttempts, currentAttempt);
  return { streak: computeConsecutiveSameFailureStreak(projected), excluded: false, isTransient: false, ...common };
}

function readHarnessG2State(metadata: unknown): HarnessG2State | null {
  const raw = asRecord(metadata).harnessG2;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  if (doc.schemaVersion !== HARNESS_G2_SCHEMA_VERSION) return null;
  if (doc.status !== "redesign_approved" && doc.status !== "escalated") return null;
  if (!nonNegativeInt(doc.redesignAttempts) || !nonNegativeInt(doc.scopedExecutionGeneration) || !nonNegativeInt(doc.scopedRetryCount)) return null;
  if (typeof doc.updatedAt !== "string" || (doc.checkpoint !== null && typeof doc.checkpoint !== "object")) return null;
  return {
    schemaVersion: HARNESS_G2_SCHEMA_VERSION, redesignAttempts: doc.redesignAttempts, status: doc.status,
    failureSignature: textOrNull(doc.failureSignature), scopedExecutionGeneration: doc.scopedExecutionGeneration,
    scopedRetryCount: doc.scopedRetryCount, checkpoint: doc.checkpoint === null ? null : doc.checkpoint as HarnessG2AdvisorCheckpoint,
    analysisId: textOrNull(doc.analysisId), escalationDecisionId: textOrNull(doc.escalationDecisionId),
    escalationReason: textOrNull(doc.escalationReason), updatedAt: doc.updatedAt,
  };
}

function scopedPrevious(prev: HarnessG2State | null, signature: string | null, stepRun: StepRun): HarnessG2State | null {
  if (!prev || prev.failureSignature !== signature) return null;
  if (prev.status === "escalated") {
    return prev.scopedExecutionGeneration === stepRun.executionGeneration && prev.scopedRetryCount === stepRun.retryCount ? prev : null;
  }
  const nextGeneration = stepRun.executionGeneration === prev.scopedExecutionGeneration + 1;
  const nextRetry = stepRun.retryCount === prev.scopedRetryCount + 1;
  return stepRun.executionGeneration <= prev.scopedExecutionGeneration + 1 && (nextGeneration || nextRetry) ? prev : null;
}

export async function evaluateHarnessG2Gate(input: HarnessG2Options & {
  companyId: string; missionId?: string | null; workflowId?: string | null; runId: string;
  stepRun: StepRun; trigger: "eligible" | "exhausted";
}): Promise<HarnessG2GateDecision> {
  const nowMs = input.now?.getTime() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const projection = projectFailureStreak(input.stepRun, nowIso);
  const redesignHandler = input.redesignHandler
    ?? (input.db ? createDefaultHarnessG2RedesignHandler(input.db, input.redesignRunnerOptions) : undefined);
  const escalationHandler = input.escalationHandler
    ?? (input.db ? createDefaultHarnessG2EscalationHandler(input.db) : undefined);
  const decision = (action: HarnessG2GateDecision["action"], reason: string, nextG2State?: HarnessG2State): HarnessG2GateDecision => ({
    action, reason, streak: projection.streak, currentAttempt: projection.currentAttempt, nextG2State,
  });
  if (!redesignHandler || !escalationHandler) return decision("allow_retry", "g2_handlers_not_configured");
  const prev = scopedPrevious(readHarnessG2State(input.stepRun.metadata), projection.failureSignature, input.stepRun);
  const base: HarnessG2RedesignContext = {
    companyId: input.companyId, missionId: input.missionId ?? null, workflowId: input.workflowId ?? null, runId: input.runId, stepRunId: input.stepRun.id,
    stepId: input.stepRun.stepId, issueId: input.stepRun.issueId, executionGeneration: input.stepRun.executionGeneration,
    retryCount: input.stepRun.retryCount, streak: projection.streak, failureSignature: projection.failureSignature,
    errorCode: projection.errorCode, errorSummary: projection.errorSummary, nowMs,
  };
  const escalate = async (
    reason: string, redesignAttempts: number, checkpoint: HarnessG2AdvisorCheckpoint | null, analysisId: string | null,
  ): Promise<HarnessG2GateDecision> => {
    let escalation: HarnessG2EscalationResult = { decisionId: null, skippedReason: "escalation_handler_threw" };
    try { escalation = await escalationHandler({ ...base, reason, analysisId }); } catch { /* terminal fail-closed state below */ }
    return decision("escalate_needs_human", reason, {
      schemaVersion: HARNESS_G2_SCHEMA_VERSION, redesignAttempts, status: "escalated",
      failureSignature: projection.failureSignature, scopedExecutionGeneration: input.stepRun.executionGeneration,
      scopedRetryCount: input.stepRun.retryCount, checkpoint, analysisId,
      escalationDecisionId: escalation.decisionId, escalationReason: reason, updatedAt: nowIso,
    });
  };
  if (prev?.status === "escalated") return decision("already_escalated", "g2_already_escalated");
  if (input.trigger === "exhausted") {
    if (!prev || prev.redesignAttempts < 1 || projection.excluded || projection.isTransient) return decision("allow_retry", "g2_not_scoped");
    return escalate("g2_post_redesign_exhausted", prev.redesignAttempts, prev.checkpoint, prev.analysisId ?? null);
  }
  if (projection.excluded || projection.isTransient || projection.streak < 2) {
    const reason = projection.excluded ? "g2_structural_gate_excluded" : projection.isTransient ? "g2_transient_excluded" : "g2_streak_below_2";
    return decision("allow_retry", reason);
  }
  const requirement = evaluateAdvisorGateRequirement({
    phase: "retry", consecutiveSameErrors: projection.streak, touchesCriticalFiles: false, hasPassVerdict: false,
  });
  const dispatchPlan = planWorkflowStepDispatch({
    requiresWrite: true, riskLevel: "medium", consecutiveFailures: projection.streak, priorSuccessRate: 0, phase: "retry",
  });
  if (!requirement.required || requirement.gate !== "g2" || !dispatchPlan.inputValid || dispatchPlan.requiredAdvisorGate !== "g2") {
    return escalate("g2_policy_mismatch", prev?.redesignAttempts ?? 0, prev?.checkpoint ?? null, prev?.analysisId ?? null);
  }
  if ((prev?.redesignAttempts ?? 0) >= 1) {
    return escalate("g2_redesign_budget_exhausted", prev?.redesignAttempts ?? 1, prev?.checkpoint ?? null, prev?.analysisId ?? null);
  }
  let checkpoint: unknown = null;
  let analysisId: string | null = null;
  let handlerThrew = false;
  try {
    const redesign = await redesignHandler(base);
    checkpoint = redesign.checkpoint;
    analysisId = redesign.analysisId ?? null;
  } catch {
    handlerThrew = true;
  }
  const verification = verifyAdvisorGateCheckpoint(checkpoint, {
    companyId: input.companyId, runId: input.runId, stepId: input.stepRun.stepId, gate: "g2",
  }, { nowMs });
  if (verification.valid && verification.allowsProgress) {
    return decision("allow_bounded_redesign_retry", "g2_redesign_checkpoint_pass", {
      schemaVersion: HARNESS_G2_SCHEMA_VERSION, redesignAttempts: 1, status: "redesign_approved",
      failureSignature: projection.failureSignature, scopedExecutionGeneration: input.stepRun.executionGeneration,
      scopedRetryCount: input.stepRun.retryCount, checkpoint: checkpoint as HarnessG2AdvisorCheckpoint, analysisId, updatedAt: nowIso,
    });
  }
  return escalate(
    handlerThrew ? "g2_redesign_handler_error" : `g2_checkpoint_${verification.reason}`, 1,
    verification.valid ? checkpoint as HarnessG2AdvisorCheckpoint : null, analysisId,
  );
}

export async function persistHarnessG2Metadata(db: Db, stepRun: StepRun, input: {
  nextG2State: HarnessG2State; clearPendingRetry: boolean; currentAttempt?: WorkflowRetryAttemptSummary;
}): Promise<{ applied: boolean; metadata?: Record<string, unknown> }> {
  const cleaned: Record<string, unknown> = { ...asRecord(stepRun.metadata), harnessG2: input.nextG2State };
  if (input.clearPendingRetry) {
    const attempts = Array.isArray(cleaned.workflowRetryAttempts) ? cleaned.workflowRetryAttempts : [];
    const last = attempts.length > 0 ? asRecord(attempts[attempts.length - 1]) : null;
    if (input.currentAttempt && last?.retryNumber !== input.currentAttempt.retryNumber) {
      cleaned.workflowRetryAttempts = appendRetryAttempt(attempts, input.currentAttempt);
    }
    delete cleaned.workflowRetry;
    delete cleaned.workflowRetryDispatchingAt;
    delete cleaned.workflowRetryExhaustion;
  }
  const updated = await db.update(workflowStepRuns).set({ metadata: cleaned }).where(and(
    eq(workflowStepRuns.id, stepRun.id), eq(workflowStepRuns.workflowRunId, stepRun.workflowRunId),
    eq(workflowStepRuns.status, "failed"), eq(workflowStepRuns.retryCount, stepRun.retryCount),
    eq(workflowStepRuns.executionGeneration, stepRun.executionGeneration),
    sql`${workflowStepRuns.metadata} IS NOT DISTINCT FROM ${JSON.stringify(stepRun.metadata)}::jsonb`,
  )).returning({ id: workflowStepRuns.id, metadata: workflowStepRuns.metadata });
  const row = updated[0];
  return row ? { applied: true, metadata: asRecord(row.metadata) } : { applied: false };
}
