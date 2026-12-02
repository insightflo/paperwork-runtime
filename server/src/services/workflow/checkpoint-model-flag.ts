import { and, eq, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { missionDedupExemptOversightReviewClause } from "../heartbeat-mission-dedup.js";
import { canonicalUuidText, uuidAwareTextEqualitySql } from "../missions/mission-identity.js";

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const CHECKPOINT_MAX_STEP_ATTEMPTS = positiveIntegerEnv("PAPERCLIP_CHECKPOINT_MAX_STEP_ATTEMPTS", 5);
export const CHECKPOINT_PAUSE_TTL_HOURS = positiveIntegerEnv("PAPERCLIP_CHECKPOINT_PAUSE_TTL_HOURS", 72);
export const CHECKPOINT_BOOT_RESUME_PER_MIN = positiveIntegerEnv("PAPERCLIP_CHECKPOINT_BOOT_RESUME_PER_MIN", 3);

function enabledGlobally(): boolean {
  const value = process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED?.trim().toLowerCase();
  return value === "1" || value === "true";
}

function normalizedCanaryMissionIds(): Set<string> {
  return new Set((process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0));
}

/** Dynamic env read: default OFF unless globally enabled or the exact mission is canary-listed. */
export function isCheckpointModelEnabledForMission(missionId: string | null | undefined): boolean {
  if (enabledGlobally()) return true;
  if (!missionId) return false;
  const normalized = missionId.trim().toLowerCase();
  return normalized.length > 0 && normalizedCanaryMissionIds().has(normalized);
}

export type CheckpointWakeupScope = {
  issueId: string | null;
  workflowStepRunId: string | null;
  stepId: string | null;
};

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function uuidText(value: unknown): string | null {
  return canonicalUuidText(value);
}

function firstUuid(...values: unknown[]): string | null {
  for (const value of values) {
    const normalized = uuidText(value);
    if (normalized) return normalized;
  }
  return null;
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    const normalized = nonEmptyText(value);
    if (normalized) return normalized;
  }
  return null;
}

/** Reads the step/issue identity carried by a wakeup or heartbeat run without mutating its payload/context. */
export function checkpointScopeFrom(input: {
  issueId?: unknown;
  workflowStepRunId?: unknown;
  stepId?: unknown;
  contextSnapshot?: unknown;
  payload?: unknown;
}): CheckpointWakeupScope {
  const context = objectRecord(input.contextSnapshot);
  const payload = objectRecord(input.payload);
  return {
    issueId: firstUuid(input.issueId, context.issueId, payload.issueId),
    workflowStepRunId: firstUuid(input.workflowStepRunId, context.workflowStepRunId, payload.workflowStepRunId),
    stepId: firstText(input.stepId, context.stepId, context.workflowStepId, payload.stepId, payload.workflowStepId),
  };
}

function hasAnyScope(scope: CheckpointWakeupScope): boolean {
  return Boolean(scope.issueId || scope.workflowStepRunId || scope.stepId);
}

function scopesOverlap(left: CheckpointWakeupScope, right: CheckpointWakeupScope): boolean {
  return Boolean(
    (left.issueId && right.issueId && left.issueId === right.issueId)
    || (left.workflowStepRunId && right.workflowStepRunId && left.workflowStepRunId === right.workflowStepRunId)
    || (left.stepId && right.stepId && left.stepId === right.stepId),
  );
}

function scopesShareComparableDimension(left: CheckpointWakeupScope, right: CheckpointWakeupScope): boolean {
  return Boolean(
    (left.issueId && right.issueId)
    || (left.workflowStepRunId && right.workflowStepRunId)
    || (left.stepId && right.stepId),
  );
}

/**
 * Canary-only blocking decision. Unknown or incomparable scope stays mission-wide (fail closed);
 * comparable non-overlap means a different step/issue may proceed in the same mission.
 */
export function checkpointRunBlocksWakeup(
  wakeupScope: CheckpointWakeupScope,
  runScope: CheckpointWakeupScope,
): boolean {
  if (!hasAnyScope(wakeupScope) || !hasAnyScope(runScope)) return true;
  if (scopesOverlap(wakeupScope, runScope)) return true;
  return !scopesShareComparableDimension(wakeupScope, runScope);
}

/** Canary query: same mission/in-flight/oversight candidate set as legacy, then exact step/issue overlap filtering. */
export async function selectCheckpointBlockingMissionRun(
  db: Pick<Db, "select">,
  input: {
    agentId: string;
    missionId: string;
    inFlightClause: SQL;
    wakeup: {
      issueId?: unknown;
      workflowStepRunId?: unknown;
      stepId?: unknown;
      contextSnapshot?: unknown;
      payload?: unknown;
    };
  },
): Promise<{ id: string } | null> {
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      issueId: heartbeatRuns.issueId,
      workflowStepRunId: heartbeatRuns.workflowStepRunId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.agentId, input.agentId),
      input.inFlightClause,
      uuidAwareTextEqualitySql(sql`heartbeat_runs.context_snapshot ->> 'missionId'`, input.missionId),
      missionDedupExemptOversightReviewClause,
    ));
  const wakeupScope = checkpointScopeFrom(input.wakeup);
  const blocking = rows.find((run) => checkpointRunBlocksWakeup(wakeupScope, checkpointScopeFrom(run)));
  return blocking ? { id: blocking.id } : null;
}
