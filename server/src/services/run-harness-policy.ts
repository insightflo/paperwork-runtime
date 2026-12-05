import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { globalProviderPacingTracker, resolveProviderMaxInflight, resolveProviderPacingTarget } from "./heartbeat-provider-pacing-tracker.js";
import { evaluateSubagentFanoutCap } from "./subagent-fanout-cap.js";

export const GAMMA = 0.92;
export const M0 = 6;
export const N_MIN = 5;
export const SHARP_THRESHOLD = 0.7;
export const VERIFIER_REJECT_WEIGHT = 2.0;
export const FORCED_SPLIT_CONSECUTIVE_ERRORS = 2;
export const HARD_MAX_SLICES = 4;
export const DEFAULT_MAX_GROUPS_PER_RUN = 3;
export const LARGE_TASK_SPLIT_MINUTES = 8;

export const ISOLATED_ERROR_CODES = new Set<string>([
  "provider_throttle", "provider_rate_limited", "provider_overloaded",
  "shutdown_interrupted", "process_lost", "config_error", "cancelled", "aborted", "budget_exceeded",
]);

export const harnessRouteRequestSchema = z.object({
  taskSummary: z.string().trim().min(1).max(1000),
  subtaskCount: z.number().int().min(1).max(8).default(1),
  independentTargets: z.array(z.string().trim().min(1).max(260)).max(16).default([]),
  consecutiveErrors: z.number().int().min(0).max(50).default(0),
  estimatedMinutes: z.number().min(0).max(240).optional(),
}).strict();

export type HarnessRouteRequest = z.infer<typeof harnessRouteRequestSchema>;
export type HarnessRouteDecisionKind = "sharp" | "split" | "forced_split" | "degrade_to_sharp";
export type PacingTrackerView = Pick<typeof globalProviderPacingTracker, "evaluate" | "inFlightCount">;

export interface HarnessOutcomeObservation {
  success: boolean;
  verifierRejected?: boolean;
  isolated?: boolean;
}

export interface EwmaBetaPosterior {
  alpha: number;
  beta: number;
  effectiveN: number;
  posteriorP: number;
  isolatedCount: number;
}

export interface HarnessRouteResponse {
  decisionId: string;
  route: HarnessRouteDecisionKind;
  reason: string;
  degradedReason?: string;
  recommendedConcurrency: number;
  maxSlices: number;
  metrics: {
    posteriorP: number;
    effectiveN: number;
    isolatedCount: number;
    consecutiveErrors: number;
    pacingReason: string;
    remainingHeadroomPct: number;
  };
}

export interface HarnessHeadroomEvaluation {
  pacingTarget: ReturnType<typeof resolveProviderPacingTarget>;
  pacingReason: string;
  canDispatchNow: boolean;
  remainingHeadroomPct: number;
  allowedToSpawn: number;
  degradedReason: string | null;
}

export interface EvaluateRunHarnessRouteInput {
  request: HarnessRouteRequest;
  outcomes: readonly HarnessOutcomeObservation[];
  run: { agentId: string; contextSnapshot?: unknown };
  agent: Parameters<typeof resolveProviderPacingTarget>[1];
  activeHarnessSliceCountForAgent: number;
  parentFanoutGroupCount: number;
  maxGroupsPerRun?: number;
  maxSlices?: number;
  isFreeLocalAdapter?: boolean;
  pacingTracker?: PacingTrackerView;
  decisionId?: string;
  nowMs?: number;
}

export interface DisjointWriteTargetSliceInput {
  id: string;
  writeTargets: readonly string[];
}

export interface WriteTargetConflict {
  sliceA: string;
  targetA: string;
  sliceB: string;
  targetB: string;
}

export type DisjointWriteTargetsResult =
  | { ok: true; resolvedBySliceId: Map<string, string[]> }
  | { ok: false; code: "duplicate_slice_id" | "invalid_write_target" | "overlapping_write_targets"; message: string; conflicts: WriteTargetConflict[] };

export function isRunHarnessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PAPERWORK_RUN_HARNESS_ENABLED?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

export function resolveMaxGroupsPerRun(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAPERWORK_RUN_HARNESS_MAX_GROUPS_PER_RUN?.trim();
  if (!raw) return DEFAULT_MAX_GROUPS_PER_RUN;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_GROUPS_PER_RUN;
  return Math.min(20, Math.floor(parsed));
}

export function computeEwmaBetaPosterior(outcomes: readonly HarnessOutcomeObservation[]): EwmaBetaPosterior {
  let alpha = 0;
  let beta = 0;
  let effectiveN = 0;
  let isolatedCount = 0;

  for (const obs of outcomes) {
    if (obs.isolated) {
      isolatedCount += 1;
      continue;
    }
    alpha = GAMMA * alpha + (obs.success ? 1.0 : 0.0);
    beta = GAMMA * beta + (obs.success ? 0.0 : obs.verifierRejected ? VERIFIER_REJECT_WEIGHT : 1.0);
    effectiveN = GAMMA * effectiveN + 1.0;
  }

  return { alpha, beta, effectiveN, posteriorP: (alpha + M0 / 2) / (alpha + beta + M0), isolatedCount };
}

export function evaluateHarnessSpawnHeadroom(input: {
  run: { agentId: string; contextSnapshot?: unknown };
  agent: Parameters<typeof resolveProviderPacingTarget>[1];
  requestedCount: number;
  activeHarnessSliceCountForAgent: number;
  parentFanoutGroupCount: number;
  maxGroupsPerRun?: number;
  maxSlices?: number;
  isFreeLocalAdapter?: boolean;
  pacingTracker?: PacingTrackerView;
  nowMs?: number;
}): HarnessHeadroomEvaluation {
  const maxGroupsPerRun = input.maxGroupsPerRun ?? resolveMaxGroupsPerRun();
  const maxSlices = Math.max(1, Math.min(HARD_MAX_SLICES, Math.floor(input.maxSlices ?? HARD_MAX_SLICES)));
  const tracker = input.pacingTracker ?? globalProviderPacingTracker;
  const pacingTarget = resolveProviderPacingTarget(input.run, input.agent);
  const harnessPacingTarget = { ...pacingTarget, configuredSlots: Math.max(pacingTarget.configuredSlots, maxSlices + 1) };
  const pacing = tracker.evaluate(harnessPacingTarget, input.nowMs);
  const inFlightForKey = tracker.inFlightCount(pacingTarget.key);

  const fleetCap = resolveProviderMaxInflight();
  const agentOccupied = Math.max(1, 1 + input.activeHarnessSliceCountForAgent);
  let remainingHeadroomPct = 0;
  if (pacing.reason === "provider_throttled") {
    remainingHeadroomPct = 10;
  } else if (pacing.reason === "ok") {
    const agentPct = Math.round(((pacing.effectiveSlots - agentOccupied) / Math.max(1, pacing.effectiveSlots)) * 100);
    const fleetPct = fleetCap !== null ? Math.round(((fleetCap - inFlightForKey) / Math.max(1, fleetCap)) * 100) : 100;
    remainingHeadroomPct = Math.max(0, Math.min(100, Math.min(agentPct, fleetPct)));
  }

  const fanoutCap = evaluateSubagentFanoutCap({
    requestedCount: Math.min(Math.max(input.requestedCount, 2), maxSlices),
    activeCount: input.activeHarnessSliceCountForAgent,
    remainingHeadroomPct,
    maxFanout: maxSlices,
    isFreeLocalAdapter: input.isFreeLocalAdapter === true,
  });

  let degradedReason: string | null = null;
  if (input.parentFanoutGroupCount >= maxGroupsPerRun) degradedReason = "max_fanout_groups_reached";
  else if (!pacing.canDispatchNow) {
    degradedReason = pacing.reason === "cooldown_active" ? "provider_cooldown_active" : "provider_throttled";
  } else if (fanoutCap.allowedToSpawn < 2) {
    degradedReason = "insufficient_slot_headroom";
  }

  return {
    pacingTarget,
    pacingReason: pacing.reason,
    canDispatchNow: pacing.canDispatchNow,
    remainingHeadroomPct,
    allowedToSpawn: fanoutCap.allowedToSpawn,
    degradedReason,
  };
}

export function evaluateRunHarnessRoute(input: EvaluateRunHarnessRouteInput): HarnessRouteResponse {
  const decisionId = input.decisionId ?? randomUUID();
  const posterior = computeEwmaBetaPosterior(input.outcomes);
  const requestedCount = Math.max(input.request.subtaskCount, input.request.independentTargets.length);
  const headroom = evaluateHarnessSpawnHeadroom({
    run: input.run, agent: input.agent, requestedCount: Math.max(requestedCount, 2),
    activeHarnessSliceCountForAgent: input.activeHarnessSliceCountForAgent, parentFanoutGroupCount: input.parentFanoutGroupCount,
    maxGroupsPerRun: input.maxGroupsPerRun, maxSlices: input.maxSlices, isFreeLocalAdapter: input.isFreeLocalAdapter,
    pacingTracker: input.pacingTracker, nowMs: input.nowMs,
  });

  const metrics = {
    posteriorP: Number(posterior.posteriorP.toFixed(6)),
    effectiveN: Number(posterior.effectiveN.toFixed(6)),
    isolatedCount: posterior.isolatedCount,
    consecutiveErrors: input.request.consecutiveErrors,
    pacingReason: headroom.pacingReason,
    remainingHeadroomPct: headroom.remainingHeadroomPct,
  };

  let candidate: "split" | "forced_split";
  let reason: string;
  if (input.request.consecutiveErrors >= FORCED_SPLIT_CONSECUTIVE_ERRORS) {
    candidate = "forced_split";
    reason = "consecutive_errors_threshold";
  } else if (input.request.subtaskCount < 2 && input.request.independentTargets.length < 2) {
    return { decisionId, route: "sharp", reason: "single_unit_task", recommendedConcurrency: 1, maxSlices: 1, metrics };
  } else if (typeof input.request.estimatedMinutes === "number" && Number.isFinite(input.request.estimatedMinutes) && input.request.estimatedMinutes >= LARGE_TASK_SPLIT_MINUTES) {
    candidate = "split";
    reason = "large_task_multi_target_split";
  } else if (posterior.effectiveN < N_MIN) {
    return { decisionId, route: "sharp", reason: "cold_start_sharp_default", recommendedConcurrency: 1, maxSlices: 1, metrics };
  } else if (posterior.posteriorP >= SHARP_THRESHOLD) {
    return { decisionId, route: "sharp", reason: "ewma_sharp_confident", recommendedConcurrency: 1, maxSlices: 1, metrics };
  } else {
    candidate = "split";
    reason = "ewma_below_sharp_threshold";
  }

  if (headroom.degradedReason) {
    return { decisionId, route: "degrade_to_sharp", reason, degradedReason: headroom.degradedReason, recommendedConcurrency: 1, maxSlices: 1, metrics };
  }
  return { decisionId, route: candidate, reason, recommendedConcurrency: headroom.allowedToSpawn, maxSlices: headroom.allowedToSpawn, metrics };
}

function isSameOrSubpath(parent: string, child: string): boolean {
  if (parent === child) return true;
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function validateDisjointWriteTargets(
  parentCwd: string,
  slices: readonly DisjointWriteTargetSliceInput[],
): DisjointWriteTargetsResult {
  if (!parentCwd || parentCwd.includes("\0")) {
    return { ok: false, code: "invalid_write_target", message: "Invalid parent workspace path", conflicts: [] };
  }
  const root = path.resolve(parentCwd);
  const seenSliceIds = new Set<string>();
  const resolvedBySliceId = new Map<string, string[]>();
  const sliceEntries: Array<{ id: string; resolved: Array<{ raw: string; abs: string }> }> = [];

  for (const slice of slices) {
    if (seenSliceIds.has(slice.id)) {
      return { ok: false, code: "duplicate_slice_id", message: `Duplicate slice id: ${slice.id}`, conflicts: [] };
    }
    seenSliceIds.add(slice.id);

    const resolvedList: Array<{ raw: string; abs: string }> = [];
    for (const target of slice.writeTargets) {
      const trimmed = target.trim();
      if (!trimmed || target.includes("\0")) {
        return { ok: false, code: "invalid_write_target", message: `Invalid write target in slice ${slice.id}`, conflicts: [] };
      }
      const abs = path.resolve(root, trimmed);
      const rel = path.relative(root, abs);
      if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return { ok: false, code: "invalid_write_target", message: `Write target escapes workspace root in slice ${slice.id}: ${trimmed}`, conflicts: [] };
      }
      resolvedList.push({ raw: trimmed, abs });
    }
    resolvedBySliceId.set(slice.id, resolvedList.map((item) => item.abs));
    sliceEntries.push({ id: slice.id, resolved: resolvedList });
  }

  const conflicts: WriteTargetConflict[] = [];
  for (let i = 0; i < sliceEntries.length; i += 1) {
    const a = sliceEntries[i]!;
    for (let j = i + 1; j < sliceEntries.length; j += 1) {
      const b = sliceEntries[j]!;
      for (const tA of a.resolved) {
        for (const tB of b.resolved) {
          if (isSameOrSubpath(tA.abs, tB.abs) || isSameOrSubpath(tB.abs, tA.abs)) {
            conflicts.push({ sliceA: a.id, targetA: tA.raw, sliceB: b.id, targetB: tB.raw });
          }
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return { ok: false, code: "overlapping_write_targets", message: `Disjoint writeTargets required; found ${conflicts.length} conflict(s)`, conflicts };
  }
  return { ok: true, resolvedBySliceId };
}
