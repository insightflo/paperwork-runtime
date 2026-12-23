import { and, desc, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperwork/db";
import { parseObject } from "../adapters/utils.js";
import {
  isTerminalAdapterFallbackConfigurationFailure, resolveAdapterFallbackAdapterType,
  resolveAdapterFallbackConfig, resolveAdapterFallbackThinking,
  selectNextAdapterFallbackEntry, shouldQueueRunFailureAdapterFallback,
} from "./heartbeat-adapter-fallback.js";
import {
  HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE,
  type resolveDevinLocalRoutingRecovery,
  shouldBlockDevinLocalFallbackCandidate,
} from "./heartbeat-adapter-routing.js";
import { enqueueDevinLocalRoutingRecoveryFallback } from "./heartbeat-devin-local-recovery.js";
import { CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD, EXECUTION_TARGET_CONTEXT_KEY, adapterFallbackEligibility, isConsecutiveNonExecutableFailureCode } from "./heartbeat-fallback-eligibility.js";
import { PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE, isNonRetryableTypedFailureErrorCode } from "./heartbeat-retry-context.js";
import { enqueueAdapterFallbackRun, type HeartbeatRetryEnqueueDeps } from "./heartbeat-retry-enqueue.js";
import { readNonEmptyString, resolveAdapterFallbackAttempt } from "./heartbeat-run-context.js";
import { buildProviderUnavailableTargetKey } from "./provider-unavailable.js";
import { globalUsageLimitGate } from "./usage-limit-gate.js";

export { EXECUTION_TARGET_CONTEXT_KEY };

const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out"] as const;
const CONSECUTIVE_FUSE_SCAN_LIMIT = 8;

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;
type DevinLocalRoutingRecovery = NonNullable<ReturnType<typeof resolveDevinLocalRoutingRecovery>>;

export type HeartbeatExecutionTarget = { readonly adapterType: string; readonly provider: string | null; readonly model: string | null };
export type PersistedExecutionTargetRun = Pick<HeartbeatRunRow, "retryOfRunId" | "contextSnapshot" | "usageJson">;
export type ConsecutiveFuseScanRow = PersistedExecutionTargetRun & Pick<HeartbeatRunRow, "id" | "status" | "errorCode">;

export function normalizeKnownTargetValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.toLowerCase() === "unknown" ? null : trimmed;
}

export function buildHeartbeatExecutionTarget(input: {
  adapterType: string;
  adapterProvider?: unknown;
  adapterModel?: unknown;
  runtimeConfig: Record<string, unknown>;
  context: Record<string, unknown>;
}): HeartbeatExecutionTarget {
  return {
    adapterType: input.adapterType,
    provider: normalizeKnownTargetValue(input.adapterProvider)
      ?? normalizeKnownTargetValue(input.runtimeConfig.provider)
      ?? normalizeKnownTargetValue(input.context.fallbackProvider),
    model: normalizeKnownTargetValue(input.adapterModel)
      ?? normalizeKnownTargetValue(input.runtimeConfig.model)
      ?? normalizeKnownTargetValue(input.context.fallbackModel),
  };
}

function isValidFallbackRetryRun(run: Pick<HeartbeatRunRow, "retryOfRunId">, ctx: Record<string, unknown>): boolean {
  return Boolean(run.retryOfRunId)
    && readNonEmptyString(ctx.wakeReason) === "adapter_fallback"
    && readNonEmptyString(ctx.fallbackOfRunId) === run.retryOfRunId;
}

export function resolvePersistedExecutionTarget(run: PersistedExecutionTargetRun, defaultAdapterType: string): HeartbeatExecutionTarget {
  const ctx = parseObject(run.contextSnapshot);
  const target = parseObject(ctx[EXECUTION_TARGET_CONTEXT_KEY]);
  const usage = parseObject(run.usageJson);
  const isFallbackRun = isValidFallbackRetryRun(run, ctx);
  return {
    adapterType: normalizeKnownTargetValue(target.adapterType)
      ?? resolveAdapterFallbackAdapterType({ run: run as HeartbeatRunRow, context: ctx, defaultAdapterType }),
    provider: normalizeKnownTargetValue(target.provider)
      ?? normalizeKnownTargetValue(usage.provider)
      ?? (isFallbackRun ? normalizeKnownTargetValue(ctx.fallbackProvider) : null),
    model: normalizeKnownTargetValue(target.model)
      ?? normalizeKnownTargetValue(usage.model)
      ?? (isFallbackRun ? normalizeKnownTargetValue(ctx.fallbackModel) : null),
  };
}

export function resolvePersistedExecutionTargetKey(run: PersistedExecutionTargetRun, defaultAdapterType: string): string | null {
  const target = resolvePersistedExecutionTarget(run, defaultAdapterType);
  const adapterType = normalizeKnownTargetValue(target.adapterType);
  if (!adapterType || target.model === null) return null;
  return JSON.stringify([adapterType.toLowerCase(), target.provider?.toLowerCase() ?? null, target.model.toLowerCase()]);
}

export type ConsecutiveNonExecutableFailureStreak = { readonly count: number; readonly errorCodes: readonly string[]; readonly allPerCallTimeFuse: boolean };

export function countConsecutivePerCallTimeFuseRows(input: { currentTargetKey: string; priorRows: ReadonlyArray<ConsecutiveFuseScanRow>; defaultAdapterType: string }): number {
  let consecutiveCount = 1;
  for (const row of input.priorRows) {
    if (row.status !== "failed" || row.errorCode !== PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE) break;
    if (resolvePersistedExecutionTargetKey(row, input.defaultAdapterType) !== input.currentTargetKey) break;
    consecutiveCount += 1;
  }
  return consecutiveCount;
}

export function countConsecutiveNonExecutableFailureRows(input: {
  currentTargetKey: string; currentErrorCode: string | null | undefined;
  priorRows: ReadonlyArray<ConsecutiveFuseScanRow>; defaultAdapterType: string;
}): ConsecutiveNonExecutableFailureStreak {
  if (!isConsecutiveNonExecutableFailureCode(input.currentErrorCode)) return { count: 0, errorCodes: [], allPerCallTimeFuse: false };
  const errorCodes: string[] = [input.currentErrorCode];
  for (const row of input.priorRows) {
    if (row.status !== "failed" || !isConsecutiveNonExecutableFailureCode(row.errorCode)) break;
    if (resolvePersistedExecutionTargetKey(row, input.defaultAdapterType) !== input.currentTargetKey) break;
    errorCodes.push(row.errorCode);
  }
  return { count: errorCodes.length, errorCodes, allPerCallTimeFuse: errorCodes.every((code) => code === PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE) };
}

async function fetchPriorTerminalRunsForStreak(db: Db, finalizedRun: HeartbeatRunRow): Promise<ConsecutiveFuseScanRow[]> {
  if (finalizedRun.issueId === null) return [];
  const workflowConditions = finalizedRun.workflowStepRunId !== null
    ? [eq(heartbeatRuns.workflowStepRunId, finalizedRun.workflowStepRunId), ...(finalizedRun.workflowExecutionGeneration !== null ? [eq(heartbeatRuns.workflowExecutionGeneration, finalizedRun.workflowExecutionGeneration)] : [])]
    : [isNull(heartbeatRuns.workflowStepRunId)];

  return db
    .select({
      id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode,
      retryOfRunId: heartbeatRuns.retryOfRunId, contextSnapshot: heartbeatRuns.contextSnapshot, usageJson: heartbeatRuns.usageJson,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, finalizedRun.companyId), eq(heartbeatRuns.issueId, finalizedRun.issueId), eq(heartbeatRuns.agentId, finalizedRun.agentId),
      ...workflowConditions, inArray(heartbeatRuns.status, [...TERMINAL_RUN_STATUSES]), ne(heartbeatRuns.id, finalizedRun.id),
      or(lt(heartbeatRuns.createdAt, finalizedRun.createdAt), and(eq(heartbeatRuns.createdAt, finalizedRun.createdAt), lt(heartbeatRuns.id, finalizedRun.id))),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(CONSECUTIVE_FUSE_SCAN_LIMIT);
}

export async function countConsecutivePerCallTimeFuse(db: Db, finalizedRun: HeartbeatRunRow, agent: Pick<AgentRow, "adapterType">): Promise<number> {
  if (finalizedRun.status !== "failed" || finalizedRun.errorCode !== PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE || finalizedRun.issueId === null) return 0;
  const currentTargetKey = resolvePersistedExecutionTargetKey(finalizedRun, agent.adapterType);
  if (!currentTargetKey) return 0;
  return countConsecutivePerCallTimeFuseRows({ currentTargetKey, priorRows: await fetchPriorTerminalRunsForStreak(db, finalizedRun), defaultAdapterType: agent.adapterType });
}

export async function countConsecutiveNonExecutableFailures(
  db: Db, finalizedRun: HeartbeatRunRow, agent: Pick<AgentRow, "adapterType">, failedErrorCode?: string | null,
): Promise<ConsecutiveNonExecutableFailureStreak> {
  const currentErrorCode = finalizedRun.errorCode ?? failedErrorCode ?? null;
  if (finalizedRun.status !== "failed" || !isConsecutiveNonExecutableFailureCode(currentErrorCode) || finalizedRun.issueId === null) {
    return { count: 0, errorCodes: [], allPerCallTimeFuse: false };
  }
  const currentTargetKey = resolvePersistedExecutionTargetKey(finalizedRun, agent.adapterType);
  if (!currentTargetKey) return { count: 0, errorCodes: [], allPerCallTimeFuse: false };
  const priorRows = await fetchPriorTerminalRunsForStreak(db, finalizedRun);
  return countConsecutiveNonExecutableFailureRows({ currentTargetKey, currentErrorCode, priorRows, defaultAdapterType: agent.adapterType });
}

function resolveFailureAdapterFallbackPlan(finalizedRun: HeartbeatRunRow, agent: AgentRow) {
  const fb = resolveAdapterFallbackConfig(agent.adapterConfig);
  const currentFallbackAttempt = resolveAdapterFallbackAttempt(finalizedRun.contextSnapshot);
  const agentConfig = parseObject(agent.adapterConfig);
  const selectedFallback = fb
    ? selectNextAdapterFallbackEntry({
        fallback: fb, currentAttempt: currentFallbackAttempt, defaultAdapterType: agent.adapterType,
        defaultCommand: readNonEmptyString(agentConfig.command) ?? undefined,
        // [PROVIDER-OUTAGE-FAILOVER rework r1] provider-less 후보도 실제 실행 키(entry ?? config)로
        // 조회한다 — 후보 run 은 agent config 를 덮어쓰는 폴백 오버레이로 실행된다.
        isCandidateBlocked: (candidate) =>
          globalUsageLimitGate.isBlocked(buildProviderUnavailableTargetKey({
            adapterType: candidate.adapterType,
            entry: { provider: candidate.provider, model: candidate.model },
            config: agentConfig,
          })).blocked
          || (candidate.adapterType === HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE && shouldBlockDevinLocalFallbackCandidate(finalizedRun.contextSnapshot)),
      })
    : null;
  const canQueue = Boolean(fb && fb.automatic && shouldQueueRunFailureAdapterFallback({ run: finalizedRun, fallback: fb }) && selectedFallback);
  return { fb, currentFallbackAttempt, selectedFallback, canQueue };
}

/**
 * [PROVIDER-OUTAGE-FAILOVER] unavailable 실패가 "healthy 폴백 후보" 를 가졌는지(automatic 켜짐 +
 * 차단되지 않은 후보 + 시도 여유). same-model 재시도/과부하 백오프를 건너뛰는 조건으로 쓴다.
 */
export function hasHealthyFailureAdapterFallbackCandidate(finalizedRun: HeartbeatRunRow, agent: AgentRow): boolean {
  return resolveFailureAdapterFallbackPlan(finalizedRun, agent).canQueue;
}

export async function resolveConsecutiveNonExecutableFallbackPrecheck(input: {
  db: Db; finalizedRun: HeartbeatRunRow; agent: AgentRow; failedErrorCode: string | null;
  overload: boolean; devinLocalRoutingRecovery: DevinLocalRoutingRecovery | null;
}): Promise<{ skipSameModelRetries: boolean; streak: ConsecutiveNonExecutableFailureStreak | null }> {
  if (input.overload || input.devinLocalRoutingRecovery || !isConsecutiveNonExecutableFailureCode(input.failedErrorCode)) {
    return { skipSameModelRetries: false, streak: null };
  }
  const streak = await countConsecutiveNonExecutableFailures(input.db, input.finalizedRun, input.agent, input.failedErrorCode);
  const canQueue = streak.count >= CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD
    && resolveFailureAdapterFallbackPlan(input.finalizedRun, input.agent).canQueue;
  return { skipSameModelRetries: canQueue, streak };
}

export async function maybeEnqueueFailureAdapterFallback(input: {
  deps: HeartbeatRetryEnqueueDeps; finalizedRun: HeartbeatRunRow; agent: AgentRow;
  failedErrorCode: string | null; exitCode: number | null; errorMessage: string | null;
  transientRetryQueued: boolean; overload: boolean; turnBudgetContinuationQueued: boolean;
  turnBudgetSuppressFallback: boolean; devinLocalRoutingRecovery: DevinLocalRoutingRecovery | null;
  consecutiveStreak?: ConsecutiveNonExecutableFailureStreak | null; nextSeq: () => number;
  /** [PROVIDER-OUTAGE-FAILOVER] 계정 수준 provider 장애 판정(heartbeat 게이트 블록에서 기록된 typed 값). */
  providerUnavailableFailure?: { reason: string; resetsAtMs: number | null } | null;
}): Promise<HeartbeatRunRow | null> {
  if (input.transientRetryQueued || input.overload || input.turnBudgetContinuationQueued || input.turnBudgetSuppressFallback) return null;
  const streak = isConsecutiveNonExecutableFailureCode(input.failedErrorCode)
    ? (input.consecutiveStreak ?? await countConsecutiveNonExecutableFailures(input.deps.db, input.finalizedRun, input.agent, input.failedErrorCode))
    : null;
  const eligibility = adapterFallbackEligibility(input.failedErrorCode, {
    consecutiveNonExecutableFailureCount: streak?.count,
    consecutivePerCallTimeFuseCount: streak?.allPerCallTimeFuse ? streak.count : undefined,
    providerUnavailableReason: input.providerUnavailableFailure?.reason,
  });
  const promotedConsecutiveNonExec = eligibility.eligible && Boolean(streak && streak.count >= CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD);
  const promotedPerCallFuse = eligibility.eligible && eligibility.failureClass === PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE;
  if (!eligibility.eligible || (isNonRetryableTypedFailureErrorCode(input.failedErrorCode) && !promotedPerCallFuse)) return null;

  const { fb, currentFallbackAttempt, selectedFallback, canQueue } = resolveFailureAdapterFallbackPlan(input.finalizedRun, input.agent);
  if (input.devinLocalRoutingRecovery) {
    return enqueueDevinLocalRoutingRecoveryFallback({
      deps: input.deps, run: input.finalizedRun, agent: input.agent, seq: input.nextSeq(),
      recovery: input.devinLocalRoutingRecovery, exitCode: input.exitCode, errorMessage: input.errorMessage,
    });
  }

  const streakMeta = promotedConsecutiveNonExec && streak
    ? { consecutiveFailureCount: streak.count, consecutiveErrorCodes: streak.errorCodes, ...(promotedPerCallFuse && streak.allPerCallTimeFuse ? { consecutiveFuseCount: streak.count } : {}) }
    : {};
  const emitWarn = (message: string, payload: Record<string, unknown>) =>
    input.deps.appendRunEvent(input.finalizedRun, input.nextSeq(), {
      eventType: "lifecycle", stream: "system", level: "warn", message,
      payload: { exitCode: input.exitCode, errorMessage: input.errorMessage, ...payload, ...streakMeta },
    });

  if (fb && !fb.automatic) {
    await emitWarn("Run failed - adapter fallback automatic disabled", { fallbackAttempt: currentFallbackAttempt, reason: "fallback_automatic_disabled" });
    return null;
  }
  if (fb && canQueue && selectedFallback) {
    const fallbackReason = input.providerUnavailableFailure
      ? `provider_unavailable:${input.providerUnavailableFailure.reason}`
      : promotedPerCallFuse && streak?.allPerCallTimeFuse
      ? PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE
      : promotedConsecutiveNonExec ? "consecutive_non_executable_failure" : "run_failed";
    const fallbackRun = await enqueueAdapterFallbackRun(input.deps, input.finalizedRun, input.agent, new Date(), {
      fallbackCommand: selectedFallback.resolvedCommand, fallbackProvider: selectedFallback.entry.provider, fallbackModel: selectedFallback.entry.model,
      fallbackThinking: selectedFallback.entry.thinking ?? resolveAdapterFallbackThinking(fb, currentFallbackAttempt + 1),
      ...(selectedFallback.resolvedAdapterType !== input.agent.adapterType ? { fallbackAdapterType: selectedFallback.resolvedAdapterType } : {}),
      fallbackCandidateIndex: selectedFallback.candidateIndex, fallbackReason,
    });
    await emitWarn(`Run failed — queued fallback ${fallbackRun?.id ?? ""}`.trim(), { fallbackRunId: fallbackRun?.id ?? null });
    return fallbackRun;
  }
  if (fb) {
    await emitWarn("Run failed - adapter fallback suppressed", {
      fallbackCommand: fb.command, fallbackAttempt: currentFallbackAttempt,
      reason: isTerminalAdapterFallbackConfigurationFailure(input.finalizedRun) ? "terminal_fallback_configuration_failure" : "fallback_attempt_limit_reached",
    });
  }
  return null;
}
