export const DEFAULT_MAX_FANOUT = 4;

export interface SubagentFanoutInput {
  requestedCount: number;
  activeCount: number;
  remainingHeadroomPct: number;
  maxFanout?: number;
  isFreeLocalAdapter?: boolean;
}

export interface SubagentFanoutDecision {
  allowedToSpawn: number;
  effectiveCap: number;
  throttled: boolean;
  reason: string;
}

type HeadroomPolicy =
  | "free_local_adapter"
  | "critical_headroom"
  | "low_headroom"
  | "normal_headroom";

function sanitizeNonNegativeCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function sanitizeMaxFanout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_FANOUT;
  return Math.max(1, Math.floor(value));
}

function sanitizeRemainingHeadroomPct(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function resolveHeadroomPolicy(
  remainingHeadroomPct: number,
  isFreeLocalAdapter: boolean,
): HeadroomPolicy {
  if (isFreeLocalAdapter) return "free_local_adapter";
  if (remainingHeadroomPct <= 10) return "critical_headroom";
  if (remainingHeadroomPct <= 25) return "low_headroom";
  return "normal_headroom";
}

function effectiveCapForPolicy(policy: HeadroomPolicy, maxFanout: number): number {
  if (policy === "critical_headroom") return 1;
  if (policy === "low_headroom") return Math.min(maxFanout, 2);
  return maxFanout;
}

function decisionReason(
  policy: HeadroomPolicy,
  requestedCount: number,
  allowedToSpawn: number,
  availableSlots: number,
): string {
  if (requestedCount === 0) return `${policy}_no_spawn_requested`;
  if (allowedToSpawn === requestedCount) return `${policy}_within_effective_cap`;
  if (availableSlots === 0) return `${policy}_no_available_slots`;
  return `${policy}_partially_throttled`;
}

export function evaluateSubagentFanoutCap(input: SubagentFanoutInput): SubagentFanoutDecision {
  const requestedCount = sanitizeNonNegativeCount(input.requestedCount);
  const activeCount = sanitizeNonNegativeCount(input.activeCount);
  const maxFanout = sanitizeMaxFanout(input.maxFanout);
  const remainingHeadroomPct = sanitizeRemainingHeadroomPct(input.remainingHeadroomPct);
  const policy = resolveHeadroomPolicy(remainingHeadroomPct, input.isFreeLocalAdapter === true);
  const effectiveCap = effectiveCapForPolicy(policy, maxFanout);
  const availableSlots = Math.max(0, effectiveCap - activeCount);
  const allowedToSpawn = Math.min(requestedCount, availableSlots);
  const throttled = allowedToSpawn < requestedCount;

  return {
    allowedToSpawn,
    effectiveCap,
    throttled,
    reason: decisionReason(policy, requestedCount, allowedToSpawn, availableSlots),
  };
}
