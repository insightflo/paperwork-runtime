export type RunStallVerdict = "active" | "slow_tool_grace" | "stalled";

export interface RunStallInput {
  lastOutputAtMs: number;
  startedAtMs: number;
  nowMs: number;
  activeToolCall?: boolean;
  idleThresholdMs?: number;
  toolGraceThresholdMs?: number;
}

export interface RunStallAssessment {
  verdict: RunStallVerdict;
  idleMs: number;
  effectiveThresholdMs: number;
  reason: string;
}

export interface HeartbeatStallInput {
  lastEventAtMs: number;
  nowMs: number;
  activeToolCall?: boolean;
  idleThresholdMs?: number;
  toolGraceThresholdMs?: number;
}

export interface HeartbeatStallClassification {
  state: RunStallVerdict;
  idleMs: number;
  effectiveThresholdMs: number;
  reason: string;
}

export type RunActivitySignal = string | {
  activeToolCall?: boolean;
  kind?: string;
} | undefined;

export interface RunActivityState {
  lastActivityAtMs: number;
  activeToolCall: boolean;
  observedToolSignal: boolean;
}

const DEFAULT_IDLE_THRESHOLD_MS = 300_000;
const DEFAULT_TOOL_GRACE_THRESHOLD_MS = 900_000;
const DEFAULT_TOOL_GRACE_EXTRA_MS = 300_000;
const MAX_TRACKED_RUN_ACTIVITY_STATES = 10_000;

const TOOL_START_KINDS = new Set(["tool_start", "tool_call", "tool_call_start", "tool_execution_start"]);
const TOOL_END_KINDS = new Set(["tool_end", "tool_result", "tool_call_end", "tool_execution_end", "tool_execution_result", "turn_end"]);

const runActivityByRunId = new Map<string, RunActivityState>();

function copyRunActivityState(state: RunActivityState): RunActivityState {
  return { ...state };
}

function normalizeSignalKind(kind: string | undefined): string | undefined {
  const normalized = kind?.trim().toLowerCase();
  return normalized ? normalized : undefined;
}

function readToolActivitySignal(signal: RunActivitySignal): boolean | null {
  if (!signal) return null;
  const explicit = typeof signal === "object" ? signal.activeToolCall : undefined;
  const kind = normalizeSignalKind(typeof signal === "string" ? signal : signal.kind);
  if (explicit === true) return true;
  if (explicit === false) return false;
  if (kind !== undefined && TOOL_START_KINDS.has(kind)) return true;
  if (kind !== undefined && TOOL_END_KINDS.has(kind)) return false;
  return null;
}

export function classifyHeartbeatStall(input: HeartbeatStallInput): HeartbeatStallClassification {
  const idleThresholdMs = input.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS;
  const toolGraceThresholdMs = input.toolGraceThresholdMs ?? DEFAULT_TOOL_GRACE_THRESHOLD_MS;
  const idleMs = Math.max(0, input.nowMs - input.lastEventAtMs);

  if (idleMs < idleThresholdMs) {
    return {
      state: "active",
      idleMs,
      effectiveThresholdMs: idleThresholdMs,
      reason: `Run produced output ${idleMs}ms ago, below the ${idleThresholdMs}ms idle threshold.`,
    };
  }

  if (input.activeToolCall && idleMs < toolGraceThresholdMs) {
    return {
      state: "slow_tool_grace",
      idleMs,
      effectiveThresholdMs: toolGraceThresholdMs,
      reason: `Run has an active tool call and is inside the ${toolGraceThresholdMs}ms tool grace threshold.`,
    };
  }

  const effectiveThresholdMs = input.activeToolCall ? toolGraceThresholdMs : idleThresholdMs;
  return {
    state: "stalled",
    idleMs,
    effectiveThresholdMs,
    reason: input.activeToolCall
      ? `Run has been idle for ${idleMs}ms, meeting or exceeding the ${effectiveThresholdMs}ms tool grace threshold.`
      : `Run has been idle for ${idleMs}ms, meeting or exceeding the ${effectiveThresholdMs}ms idle threshold.`,
  };
}

export function assessRunStall(input: RunStallInput): RunStallAssessment {
  const classification = classifyHeartbeatStall({
    lastEventAtMs: Math.max(input.lastOutputAtMs, input.startedAtMs),
    nowMs: input.nowMs,
    activeToolCall: input.activeToolCall,
    idleThresholdMs: input.idleThresholdMs,
    toolGraceThresholdMs: input.toolGraceThresholdMs,
  });
  return {
    verdict: classification.state,
    idleMs: classification.idleMs,
    effectiveThresholdMs: classification.effectiveThresholdMs,
    reason: classification.reason,
  };
}

export function recordRunActivitySignal(
  runId: string,
  signal?: RunActivitySignal,
  nowMs = Date.now(),
): RunActivityState {
  const previous = runActivityByRunId.get(runId) ?? {
    lastActivityAtMs: 0,
    activeToolCall: false,
    observedToolSignal: false,
  };
  const next: RunActivityState = {
    ...previous,
    lastActivityAtMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
  };
  const toolActivity = readToolActivitySignal(signal);
  if (toolActivity !== null) {
    next.activeToolCall = toolActivity;
    next.observedToolSignal = true;
  }
  runActivityByRunId.delete(runId);
  runActivityByRunId.set(runId, next);
  if (runActivityByRunId.size > MAX_TRACKED_RUN_ACTIVITY_STATES) {
    const oldestRunId = runActivityByRunId.keys().next().value;
    if (oldestRunId !== undefined) runActivityByRunId.delete(oldestRunId);
  }
  return copyRunActivityState(next);
}

export function getRunActivityState(runId: string): RunActivityState | undefined {
  const state = runActivityByRunId.get(runId);
  return state ? copyRunActivityState(state) : undefined;
}

export function clearRunActivityState(runId: string): void {
  runActivityByRunId.delete(runId);
}

export function assessTrackedRunStall(input: {
  runId: string;
  updatedAt: Date | string;
  nowMs: number;
  baseTimeoutMs: number;
  toolGraceExtraMs?: number;
  optInIdleThresholdMs?: number | null;
}): {
  shouldReap: boolean;
  classification: HeartbeatStallClassification;
  activeToolCall: boolean;
  lastEventAtMs: number;
} {
  const inMemoryState = getRunActivityState(input.runId);
  const dbUpdatedAtMs = new Date(input.updatedAt).getTime();
  const lastEventAtMs = Math.max(
    Number.isFinite(dbUpdatedAtMs) ? dbUpdatedAtMs : 0,
    inMemoryState?.lastActivityAtMs ?? 0,
  );
  const optInMs = input.optInIdleThresholdMs;
  const mayUseOptIn = inMemoryState?.observedToolSignal === true
    && typeof optInMs === "number"
    && Number.isFinite(optInMs)
    && optInMs > 0;
  const idleThresholdMs = mayUseOptIn
    ? Math.min(optInMs, input.baseTimeoutMs)
    : input.baseTimeoutMs;
  const requestedGraceExtraMs = input.toolGraceExtraMs ?? DEFAULT_TOOL_GRACE_EXTRA_MS;
  const toolGraceExtraMs = Number.isFinite(requestedGraceExtraMs)
    ? Math.max(0, requestedGraceExtraMs)
    : 0;
  const toolGraceThresholdMs = input.baseTimeoutMs + toolGraceExtraMs;
  const activeToolCall = inMemoryState?.activeToolCall === true;
  const classification = classifyHeartbeatStall({
    lastEventAtMs,
    nowMs: input.nowMs,
    activeToolCall,
    idleThresholdMs,
    toolGraceThresholdMs,
  });
  return {
    shouldReap: classification.state === "stalled",
    classification,
    activeToolCall,
    lastEventAtMs,
  };
}
