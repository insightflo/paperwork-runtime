import { and, asc, desc, eq, sql } from "drizzle-orm";
import { agents, heartbeatRuns, issues, workflowStepRuns, type Db } from "@paperwork/db";
import { countSessionFileMessages, hasSessionCompactionThresholds, resolveSessionCompactionPolicy, TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY } from "@paperwork/adapter-utils";
import { parseObject } from "../adapters/utils.js";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import {
  formatCount,
  readRawUsageTotals,
  resolveSessionRotationTokenTrigger,
  type UsageTotals,
} from "./heartbeat-usage-totals.js";
import { summarizeHeartbeatRunResultJson } from "./heartbeat-run-summary.js";
import { resolveMissionDecisionLogPointer } from "./missions/mission-runtime-manager.js";
import { buildSessionHandoffArtifact, type SessionHandoffArtifact } from "./session-handoff-artifact.js";

export const TURN_BUDGET_EXCEEDED_ERROR_CODE = "turn_budget_exceeded" as const;
export const TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE = "turn_budget_continuation_would_rotate" as const;
export const TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE = "turn_budget_continuation_checkpoint_invalid" as const;
export const NO_PROGRESS_LOOP_ERROR_CODE = "no_progress_loop" as const;
export const PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE = "per_call_time_fuse_exceeded" as const;
export const TURN_BUDGET_CONTINUATION_COUNT_KEY = "turnBudgetContinuationCount" as const;
export const TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY = "turnBudgetContinuationOfRunId" as const;
export const TURN_BUDGET_CONTINUATION_ADMISSION_KEY = "turnBudgetContinuationAdmission" as const;

export type HeartbeatFailureAutoRetryDecision =
  | { action: "continue_once"; reason: "turn_budget_resume" }
  | {
      action: "block";
      reason:
        | "no_progress_loop"
        | "turn_budget_retry_exhausted"
        | "turn_budget_missing_session_checkpoint"
        | "turn_budget_continuation_would_rotate"
        | "turn_budget_continuation_checkpoint_invalid";
    }
  | { action: "not_applicable" };

function continuationCount(context: Record<string, unknown> | null | undefined): number {
  const raw = context?.[TURN_BUDGET_CONTINUATION_COUNT_KEY];
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

/**
 * Typed adapter failure outcomes that must never start another paid run automatically.
 * Classified by the typed error code only — never by message text — so fuse aborts and
 * strict-continuation rejections cannot be re-executed through fallback, transient retry,
 * or text-based overload recovery.
 */
export function isNonRetryableTypedFailureErrorCode(errorCode: string | null | undefined): boolean {
  return errorCode === PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE
    || errorCode === TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE
    || errorCode === TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE;
}

export function turnBudgetContinuationCount(context: Record<string, unknown> | null | undefined): number {
  return continuationCount(context);
}

export function isTurnBudgetContinuationContext(context: Record<string, unknown> | null | undefined): boolean {
  return readNonEmptyString(context?.[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]) !== null;
}

export function stripTurnBudgetContinuationContext(
  context: Record<string, unknown>,
  opts?: { readonly preserveCount?: boolean },
): Record<string, unknown> {
  const copy = { ...context };
  delete copy[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY];
  delete copy[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY];
  delete copy[TURN_BUDGET_CONTINUATION_ADMISSION_KEY];
  if (!opts?.preserveCount) delete copy[TURN_BUDGET_CONTINUATION_COUNT_KEY];
  return copy;
}

export function evaluateHeartbeatFailureAutoRetryPolicy(input: {
  errorCode: string | null;
  sessionIdAfter?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
}): HeartbeatFailureAutoRetryDecision {
  if (input.errorCode === NO_PROGRESS_LOOP_ERROR_CODE) {
    return { action: "block", reason: "no_progress_loop" };
  }
  if (input.errorCode === TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE) {
    return { action: "block", reason: "turn_budget_continuation_would_rotate" };
  }
  if (input.errorCode === TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE) {
    return { action: "block", reason: "turn_budget_continuation_checkpoint_invalid" };
  }
  if (input.errorCode !== TURN_BUDGET_EXCEEDED_ERROR_CODE) {
    return { action: "not_applicable" };
  }
  if (continuationCount(input.contextSnapshot) >= 1) {
    return { action: "block", reason: "turn_budget_retry_exhausted" };
  }
  if (!readNonEmptyString(input.sessionIdAfter)) {
    return { action: "block", reason: "turn_budget_missing_session_checkpoint" };
  }
  return { action: "continue_once", reason: "turn_budget_resume" };
}

/** Display/session context only. Typed producer identity is validated separately from the original wake. */
export async function retryContext(db: Db, companyId: string, issueId: string | null, context: Record<string, unknown>) {
  let missionId = readNonEmptyString(context.missionId);
  let workflowRunId = readNonEmptyString(context.workflowRunId);
  let stepId = readNonEmptyString(context.workflowStepId) ?? readNonEmptyString(context.stepId);
  if (issueId && (!missionId || !workflowRunId || !stepId)) {
    const row = await db.select({ missionId: issues.missionId, workflowRunId: workflowStepRuns.workflowRunId, stepId: workflowStepRuns.stepId })
      .from(issues).leftJoin(workflowStepRuns, eq(workflowStepRuns.issueId, issues.id))
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
      .orderBy(desc(workflowStepRuns.startedAt), desc(workflowStepRuns.completedAt)).limit(1).then(rows => rows[0] ?? null);
    missionId = missionId ?? row?.missionId ?? null;
    workflowRunId = workflowRunId ?? row?.workflowRunId ?? null;
    stepId = stepId ?? row?.stepId ?? null;
  }
  return { missionId, workflowRunId, stepId };
}

export type IssueScopedRawSessionResumeDecision =
  | { readonly rotate: false }
  | { readonly rotate: true; readonly previousSessionId: string; readonly reason: string };

async function getLatestRunForSession(db: Db, agentId: string, sessionId: string, opts?: { excludeRunId?: string | null }) {
  const conditions = [eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.sessionIdAfter, sessionId)];
  if (opts?.excludeRunId) conditions.push(sql`${heartbeatRuns.id} <> ${opts.excludeRunId}`);
  return db.select().from(heartbeatRuns).where(and(...conditions))
    .orderBy(desc(heartbeatRuns.createdAt)).limit(1).then((rows) => rows[0] ?? null);
}

export async function evaluateIssueScopedRawSessionResume(db: Db, input: {
  readonly agentId: string;
  readonly currentIssueId: string | null;
  readonly currentMissionId: string | null;
  readonly currentRunId?: string | null;
  readonly sessionId: string | null;
}): Promise<IssueScopedRawSessionResumeDecision> {
  const currentIssueId = readNonEmptyString(input.currentIssueId);
  const currentMissionId = readNonEmptyString(input.currentMissionId);
  const sessionId = readNonEmptyString(input.sessionId);
  if (!sessionId || (!currentIssueId && !currentMissionId)) return { rotate: false };
  const previousRun = await getLatestRunForSession(db, input.agentId, sessionId, { excludeRunId: input.currentRunId });
  const previousContext = parseObject(previousRun?.contextSnapshot);
  const previousMissionId = readNonEmptyString(previousContext.missionId);
  if (currentMissionId && previousMissionId && previousMissionId !== currentMissionId) {
    return { rotate: true, previousSessionId: sessionId, reason: `mission changed from ${previousMissionId} to ${currentMissionId}` };
  }
  const previousIssueId = readNonEmptyString(previousRun?.issueId) ?? readNonEmptyString(previousContext.issueId);
  if (!currentIssueId || !previousIssueId || previousIssueId === currentIssueId) return { rotate: false };
  return { rotate: true, previousSessionId: sessionId, reason: `workflow step issue changed from ${previousIssueId} to ${currentIssueId}` };
}

async function getOldestRunForSession(db: Db, agentId: string, sessionId: string) {
  return db.select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.sessionIdAfter, sessionId)))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id)).limit(1).then((rows) => rows[0] ?? null);
}

export async function getLatestRawUsageForSession(db: Db, companyId: string, agentId: string, sessionId: string, opts?: { excludeRunId?: string | null }) {
  const conditions = [
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.sessionIdAfter, sessionId),
    sql`${heartbeatRuns.usageJson} is not null`,
  ];
  if (opts?.excludeRunId) conditions.push(sql`${heartbeatRuns.id} <> ${opts.excludeRunId}`);
  const pageSize = 50;
  for (let offset = 0; ; offset += pageSize) {
    const rows = await db.select({ usageJson: heartbeatRuns.usageJson }).from(heartbeatRuns)
      .where(and(...conditions)).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(pageSize).offset(offset);
    for (const row of rows) {
      const usage = readRawUsageTotals(row.usageJson);
      if (usage) return usage;
    }
    if (rows.length < pageSize) return null;
  }
}

export type SessionCompactionDecision = {
  rotate: boolean;
  reason: string | null;
  handoffMarkdown: string | null;
  handoffArtifact: SessionHandoffArtifact | null;
  previousRunId: string | null;
};

export async function evaluateSessionCompaction(db: Db, input: {
  agent: typeof agents.$inferSelect;
  sessionId: string | null;
  issueId: string | null;
  missionId?: string | null;
  isTurnBudgetContinuation?: boolean;
}): Promise<SessionCompactionDecision> {
  const { agent, sessionId, issueId } = input;
  const inactive = { rotate: false, reason: null, handoffMarkdown: null, handoffArtifact: null, previousRunId: null };
  if (!sessionId) return inactive;
  const resolvedPolicy = resolveSessionCompactionPolicy(agent.adapterType, agent.runtimeConfig);
  const { policy } = resolvedPolicy;
  if (!policy.enabled || !hasSessionCompactionThresholds(policy)) return inactive;
  const fetchLimit = Math.max(policy.maxSessionRuns > 0 ? policy.maxSessionRuns + 1 : 0, 4);
  const runs = await db.select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt, usageJson: heartbeatRuns.usageJson, resultJson: heartbeatRuns.resultJson, error: heartbeatRuns.error })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, agent.id), eq(heartbeatRuns.sessionIdAfter, sessionId)))
    .orderBy(desc(heartbeatRuns.createdAt)).limit(fetchLimit);
  if (runs.length === 0) return inactive;
  const latestRun = runs[0] ?? null;
  const oldestRun = policy.maxSessionAgeHours > 0 ? await getOldestRunForSession(db, agent.id, sessionId) : runs[runs.length - 1] ?? latestRun;
  const latestRawUsage = policy.maxRawInputTokens > 0
    ? runs.map((run) => readRawUsageTotals(run.usageJson)).find((usage): usage is UsageTotals => usage !== null)
      ?? await getLatestRawUsageForSession(db, agent.companyId, agent.id, sessionId)
    : null;
  const tokenRotationTrigger = resolveSessionRotationTokenTrigger(latestRawUsage, policy.maxRawInputTokens);
  const sessionAgeHours = latestRun && oldestRun
    ? Math.max(0, (new Date(latestRun.createdAt).getTime() - new Date(oldestRun.createdAt).getTime()) / (1000 * 60 * 60))
    : 0;
  let reason: string | null = null;
  const effectiveMaxSessionMessages = policy.maxSessionMessages > 0 && input.isTurnBudgetContinuation
    && resolvedPolicy.explicitOverride.maxSessionMessages === undefined
    ? policy.maxSessionMessages * 2 : policy.maxSessionMessages;
  if (effectiveMaxSessionMessages > 0) {
    const sessionMessageCount = await countSessionFileMessages(sessionId, { stopAfter: effectiveMaxSessionMessages });
    if (sessionMessageCount !== null && sessionMessageCount > effectiveMaxSessionMessages) {
      reason = `session exceeded ${effectiveMaxSessionMessages} messages`;
    }
  }
  if (!reason && policy.maxSessionRuns > 0 && runs.length > policy.maxSessionRuns) {
    reason = `session exceeded ${policy.maxSessionRuns} runs`;
  } else if (tokenRotationTrigger) {
    reason = tokenRotationTrigger.source === "turn_context"
      ? `session turn context reached ${formatCount(tokenRotationTrigger.tokens)} tokens (threshold ${formatCount(policy.maxRawInputTokens)})`
      : tokenRotationTrigger.source === "raw_input"
        ? `session raw input reached ${formatCount(tokenRotationTrigger.tokens)} tokens (threshold ${formatCount(policy.maxRawInputTokens)})`
        : `session cached input reached ${formatCount(tokenRotationTrigger.tokens)} tokens (threshold ${formatCount(policy.maxRawInputTokens)})`;
  } else if (policy.maxSessionAgeHours > 0 && sessionAgeHours >= policy.maxSessionAgeHours) {
    reason = `session age reached ${Math.floor(sessionAgeHours)} hours`;
  }
  if (!reason || !latestRun) return { ...inactive, previousRunId: latestRun?.id ?? null };
  const latestSummary = summarizeHeartbeatRunResultJson(latestRun.resultJson);
  const latestTextSummary = readNonEmptyString(latestSummary?.summary) ?? readNonEmptyString(latestSummary?.result)
    ?? readNonEmptyString(latestSummary?.message) ?? readNonEmptyString(latestRun.error);
  const decisionLogPointer = input.missionId ? await resolveMissionDecisionLogPointer(db, input.missionId) : null;
  const handoffMarkdown = [
    "Paperwork session handoff:", `- Previous session: ${sessionId}`, issueId ? `- Issue: ${issueId}` : "", `- Rotation reason: ${reason}`,
    latestTextSummary ? `- Last run summary: ${latestTextSummary}` : "",
    decisionLogPointer ? `- Mission decision log: mission ${decisionLogPointer.missionId} rolling state revision ${decisionLogPointer.revision} (authoritative decision statuses: confirmed/under_review/retired)` : "",
    "Continue from the current task state. Rebuild only the minimum context you need.",
  ].filter(Boolean).join("\n");
  const handoffArtifact = buildSessionHandoffArtifact({
    previousSessionId: sessionId, previousRunId: latestRun.id, issueId, rotationReason: reason,
    lastRunSummaryText: latestTextSummary ?? null, missionDecisionLogPointer: decisionLogPointer ?? undefined,
  });
  return { rotate: true, reason, handoffMarkdown, handoffArtifact, previousRunId: latestRun.id };
}

export type TurnBudgetContinuationRotationDecision =
  | { readonly rotate: false; readonly kind: null; readonly reason: null }
  | {
      readonly rotate: true;
      readonly kind: "scope_changed" | "session_compaction";
      readonly reason: string;
      readonly handoffMarkdown: string | null;
      readonly handoffArtifact: SessionHandoffArtifact | null;
    };

export async function evaluateTurnBudgetContinuationRotation(db: Db, input: {
  agent: typeof agents.$inferSelect;
  issueId: string | null;
  missionId: string | null;
  sessionId: string;
  currentRunId?: string | null;
}): Promise<TurnBudgetContinuationRotationDecision> {
  const scoped = await evaluateIssueScopedRawSessionResume(db, {
    agentId: input.agent.id,
    currentIssueId: input.issueId,
    currentMissionId: input.missionId,
    currentRunId: input.currentRunId,
    sessionId: input.sessionId,
  });
  if (scoped.rotate) {
    return {
      rotate: true,
      kind: "scope_changed",
      reason: scoped.reason,
      handoffMarkdown: null,
      handoffArtifact: null,
    };
  }
  const compacted = await evaluateSessionCompaction(db, {
    agent: input.agent,
    issueId: input.issueId,
    missionId: input.missionId,
    sessionId: input.sessionId,
    isTurnBudgetContinuation: true,
  });
  return compacted.rotate && compacted.reason
    ? {
        rotate: true,
        kind: "session_compaction",
        reason: compacted.reason,
        handoffMarkdown: compacted.handoffMarkdown,
        handoffArtifact: compacted.handoffArtifact,
      }
    : { rotate: false, kind: null, reason: null };
}
