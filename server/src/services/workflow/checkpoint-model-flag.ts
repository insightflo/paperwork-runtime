import { and, eq, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { readPaperworkEnv } from "@paperclipai/shared/env-compat";
import { missionDedupExemptOversightReviewClause } from "../heartbeat-mission-dedup.js";
import { canonicalUuidText, uuidAwareTextEqualitySql } from "../missions/mission-identity.js";
import type { DecisionGatePromotionConfig } from "./decision-gate-promotion.js";

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = readPaperworkEnv(name);
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const CHECKPOINT_MAX_STEP_ATTEMPTS = positiveIntegerEnv("PAPERWORK_CHECKPOINT_MAX_STEP_ATTEMPTS", 5);
export const CHECKPOINT_PAUSE_TTL_HOURS = positiveIntegerEnv("PAPERWORK_CHECKPOINT_PAUSE_TTL_HOURS", 72);
export const CHECKPOINT_BOOT_RESUME_PER_MIN = positiveIntegerEnv("PAPERWORK_CHECKPOINT_BOOT_RESUME_PER_MIN", 3);

function enabledGlobally(): boolean {
  const value = readPaperworkEnv("PAPERWORK_CHECKPOINT_MODEL_ENABLED")?.trim().toLowerCase();
  return value === "1" || value === "true";
}

function normalizedCanaryMissionIds(): Set<string> {
  return new Set((readPaperworkEnv("PAPERWORK_CHECKPOINT_MODEL_CANARY_MISSIONS") ?? "")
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

export type DecisionGateSharpMode = "off" | "shadow" | "on";
export type DecisionGatePluginMode = "off" | "shadow" | "on";

/** Dynamic env read: always forced OFF when the mission's checkpoint master canary is OFF. */
export function getDecisionGateSharpMode(missionId: string | null | undefined): DecisionGateSharpMode {
  if (!isCheckpointModelEnabledForMission(missionId)) return "off";
  const raw = readPaperworkEnv("PAPERWORK_DECISION_GATE_SHARP_MODE")?.trim().toLowerCase();
  return raw === "shadow" || raw === "on" || raw === "off" ? raw : "off";
}

/** Dynamic env read: always forced OFF when the mission's checkpoint master canary is OFF. */
export function getDecisionGatePluginMode(missionId: string | null | undefined): DecisionGatePluginMode {
  if (!isCheckpointModelEnabledForMission(missionId)) return "off";
  const raw = readPaperworkEnv("PAPERWORK_DECISION_GATE_PLUGIN_MODE")?.trim().toLowerCase();
  return raw === "shadow" || raw === "on" || raw === "off" ? raw : "off";
}

/** P0-55b live mode guard: requires BOTH plugin & sharp modes non-off, and structurally clamps "on" -> "shadow". */
export function getEffectiveDecisionGateLiveMode(missionId: string | null | undefined): "off" | "shadow" {
  if (getDecisionGatePluginMode(missionId) === "off" || getDecisionGateSharpMode(missionId) === "off") {
    return "off";
  }
  return "shadow";
}

export type DecisionGateAMode = "off" | "shadow" | "on";

/** Dynamic env read: always forced OFF when the mission's checkpoint master canary is OFF. */
export function getDecisionGateAMode(missionId: string | null | undefined): DecisionGateAMode {
  if (!isCheckpointModelEnabledForMission(missionId)) return "off";
  const raw = readPaperworkEnv("PAPERWORK_DECISION_GATE_A_MODE")?.trim().toLowerCase();
  return raw === "shadow" || raw === "on" || raw === "off" ? raw : "off";
}

/** Secondary double-lock env flag required before Gate A can execute live mutations ("on"). */
export function isDecisionGateAExecuteUnlocked(): boolean {
  const raw = readPaperworkEnv("PAPERWORK_DECISION_GATE_A_EXECUTE_ENABLED")?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** Effective Gate A mode: requires sharp != off (anti-spam ledger persistence) and double-lock for "on". */
export function getEffectiveDecisionGateAMode(missionId: string | null | undefined): DecisionGateAMode {
  const mode = getDecisionGateAMode(missionId);
  if (mode === "off" || getDecisionGateSharpMode(missionId) === "off") return "off";
  if (mode === "on" && !isDecisionGateAExecuteUnlocked()) return "shadow";
  return mode;
}

function clampedIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = readPaperworkEnv(name)?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function unitIntervalEnv(
  name: string,
  fallback: number,
  bounds: { min: number; max: number; minInclusive: boolean; maxInclusive: boolean; clampHigh?: boolean },
): number {
  const raw = readPaperworkEnv(name)?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  if (bounds.minInclusive ? parsed < bounds.min : parsed <= bounds.min) return fallback;
  if (bounds.maxInclusive ? parsed > bounds.max : parsed >= bounds.max) {
    return bounds.clampHigh && bounds.maxInclusive ? bounds.max : fallback;
  }
  return parsed;
}

/** Dynamic env read with fail-closed bounds for Tier-3 sharp promotion thresholds. */
export function getDecisionGateSharpPromotionConfig(): DecisionGatePromotionConfig {
  const promoteEwma = unitIntervalEnv("PAPERWORK_DECISION_GATE_SHARP_PROMOTE_EWMA", 0.85, {
    min: 0, max: 1, minInclusive: false, maxInclusive: true, clampHigh: true,
  });
  let demoteEwma = unitIntervalEnv("PAPERWORK_DECISION_GATE_SHARP_DEMOTE_EWMA", 0.70, {
    min: 0, max: 1, minInclusive: true, maxInclusive: false,
  });
  if (demoteEwma >= promoteEwma) demoteEwma = Math.min(0.70, promoteEwma * 0.85);
  return {
    minSamples: clampedIntEnv("PAPERWORK_DECISION_GATE_SHARP_MIN_SAMPLES", 5, 1, 100),
    promoteEwma,
    demoteEwma,
    alpha: unitIntervalEnv("PAPERWORK_DECISION_GATE_SHARP_ALPHA", 0.20, {
      min: 0, max: 1, minInclusive: false, maxInclusive: true, clampHigh: true,
    }),
    cooldownTier2Wins: clampedIntEnv("PAPERWORK_DECISION_GATE_SHARP_COOLDOWN_WINS", 3, 1, 20),
    trailingWindow: clampedIntEnv("PAPERWORK_DECISION_GATE_SHARP_TRAILING_WINDOW", 5, 1, 100),
  };
}
