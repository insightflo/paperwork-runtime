import { and, desc, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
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
import { EXECUTION_TARGET_CONTEXT_KEY, adapterFallbackEligibility } from "./heartbeat-fallback-eligibility.js";
import { PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE, isNonRetryableTypedFailureErrorCode } from "./heartbeat-retry-context.js";
import { enqueueAdapterFallbackRun, type HeartbeatRetryEnqueueDeps } from "./heartbeat-retry-enqueue.js";
import { readNonEmptyString, resolveAdapterFallbackAttempt } from "./heartbeat-run-context.js";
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

export function countConsecutivePerCallTimeFuseRows(input: {
  currentTargetKey: string;
  priorRows: ReadonlyArray<ConsecutiveFuseScanRow>;
  defaultAdapterType: string;
}): number {
  let consecutiveCount = 1;
  for (const row of input.priorRows) {
    if (row.status !== "failed" || row.errorCode !== PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE) break;
    if (resolvePersistedExecutionTargetKey(row, input.defaultAdapterType) !== input.currentTargetKey) break;
    consecutiveCount += 1;
  }
  return consecutiveCount;
}

export async function countConsecutivePerCallTimeFuse(db: Db, finalizedRun: HeartbeatRunRow, agent: Pick<AgentRow, "adapterType">): Promise<number> {
  if (finalizedRun.status !== "failed" || finalizedRun.errorCode !== PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE || finalizedRun.issueId === null) {
    return 0;
  }
  const currentTargetKey = resolvePersistedExecutionTargetKey(finalizedRun, agent.adapterType);
  if (!currentTargetKey) return 0;

  const workflowConditions = finalizedRun.workflowStepRunId !== null
    ? [
        eq(heartbeatRuns.workflowStepRunId, finalizedRun.workflowStepRunId),
        ...(finalizedRun.workflowExecutionGeneration !== null
          ? [eq(heartbeatRuns.workflowExecutionGeneration, finalizedRun.workflowExecutionGeneration)]
          : []),
      ]
    : [isNull(heartbeatRuns.workflowStepRunId)];

  const priorRows = await db
    .select({
      id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode,
      retryOfRunId: heartbeatRuns.retryOfRunId, contextSnapshot: heartbeatRuns.contextSnapshot, usageJson: heartbeatRuns.usageJson,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, finalizedRun.companyId),
      eq(heartbeatRuns.issueId, finalizedRun.issueId),
      eq(heartbeatRuns.agentId, finalizedRun.agentId),
      ...workflowConditions,
      inArray(heartbeatRuns.status, [...TERMINAL_RUN_STATUSES]),
      ne(heartbeatRuns.id, finalizedRun.id),
      or(
        lt(heartbeatRuns.createdAt, finalizedRun.createdAt),
        and(eq(heartbeatRuns.createdAt, finalizedRun.createdAt), lt(heartbeatRuns.id, finalizedRun.id)),
      ),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(CONSECUTIVE_FUSE_SCAN_LIMIT);

  return countConsecutivePerCallTimeFuseRows({ currentTargetKey, priorRows, defaultAdapterType: agent.adapterType });
}

export async function maybeEnqueueFailureAdapterFallback(input: {
  deps: HeartbeatRetryEnqueueDeps;
  finalizedRun: HeartbeatRunRow;
  agent: AgentRow;
  failedErrorCode: string | null;
  exitCode: number | null;
  errorMessage: string | null;
  transientRetryQueued: boolean;
  overload: boolean;
  turnBudgetContinuationQueued: boolean;
  turnBudgetSuppressFallback: boolean;
  devinLocalRoutingRecovery: DevinLocalRoutingRecovery | null;
  nextSeq: () => number;
}): Promise<HeartbeatRunRow | null> {
  if (input.transientRetryQueued || input.overload || input.turnBudgetContinuationQueued || input.turnBudgetSuppressFallback) {
    return null;
  }
  const consecutivePerCallTimeFuseCount = input.failedErrorCode === PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE
    ? await countConsecutivePerCallTimeFuse(input.deps.db, input.finalizedRun, input.agent)
    : undefined;
  const eligibility = adapterFallbackEligibility(input.failedErrorCode, { consecutivePerCallTimeFuseCount });
  const promotedPerCallFuse = eligibility.eligible && eligibility.failureClass === PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE;
  if (!eligibility.eligible || (isNonRetryableTypedFailureErrorCode(input.failedErrorCode) && !promotedPerCallFuse)) {
    return null;
  }

  const fb = resolveAdapterFallbackConfig(input.agent.adapterConfig);
  const currentFallbackAttempt = resolveAdapterFallbackAttempt(input.finalizedRun.contextSnapshot);
  const selectedFallback = fb
    ? selectNextAdapterFallbackEntry({
        fallback: fb,
        currentAttempt: currentFallbackAttempt,
        defaultAdapterType: input.agent.adapterType,
        defaultCommand: readNonEmptyString(parseObject(input.agent.adapterConfig).command) ?? undefined,
        isCandidateBlocked: (candidate) =>
          globalUsageLimitGate.isBlocked(candidate).blocked
          || (candidate.adapterType === HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE
            && shouldBlockDevinLocalFallbackCandidate(input.finalizedRun.contextSnapshot)),
      })
    : null;

  if (input.devinLocalRoutingRecovery) {
    return enqueueDevinLocalRoutingRecoveryFallback({
      deps: input.deps, run: input.finalizedRun, agent: input.agent, seq: input.nextSeq(),
      recovery: input.devinLocalRoutingRecovery, exitCode: input.exitCode, errorMessage: input.errorMessage,
    });
  }

  const fuseMeta = promotedPerCallFuse ? { consecutiveFuseCount: consecutivePerCallTimeFuseCount } : {};
  const emitWarn = (message: string, payload: Record<string, unknown>) =>
    input.deps.appendRunEvent(input.finalizedRun, input.nextSeq(), {
      eventType: "lifecycle", stream: "system", level: "warn", message,
      payload: { exitCode: input.exitCode, errorMessage: input.errorMessage, ...payload, ...fuseMeta },
    });

  if (fb && !fb.automatic) {
    await emitWarn("Run failed - adapter fallback automatic disabled", {
      fallbackAttempt: currentFallbackAttempt, reason: "fallback_automatic_disabled",
    });
    return null;
  }
  if (fb && shouldQueueRunFailureAdapterFallback({ run: input.finalizedRun, fallback: fb }) && selectedFallback) {
    const fallbackRun = await enqueueAdapterFallbackRun(input.deps, input.finalizedRun, input.agent, new Date(), {
      fallbackCommand: selectedFallback.resolvedCommand,
      fallbackProvider: selectedFallback.entry.provider,
      fallbackModel: selectedFallback.entry.model,
      fallbackThinking: selectedFallback.entry.thinking ?? resolveAdapterFallbackThinking(fb, currentFallbackAttempt + 1),
      ...(selectedFallback.resolvedAdapterType !== input.agent.adapterType ? { fallbackAdapterType: selectedFallback.resolvedAdapterType } : {}),
      fallbackCandidateIndex: selectedFallback.candidateIndex,
      fallbackReason: promotedPerCallFuse ? PER_CALL_TIME_FUSE_EXCEEDED_ERROR_CODE : "run_failed",
    });
    await emitWarn(`Run failed — queued fallback ${fallbackRun?.id ?? ""}`.trim(), { fallbackRunId: fallbackRun?.id ?? null });
    return fallbackRun;
  }
  if (fb) {
    await emitWarn("Run failed - adapter fallback suppressed", {
      fallbackCommand: fb.command,
      fallbackAttempt: currentFallbackAttempt,
      reason: isTerminalAdapterFallbackConfigurationFailure(input.finalizedRun)
        ? "terminal_fallback_configuration_failure" : "fallback_attempt_limit_reached",
    });
  }
  return null;
}
