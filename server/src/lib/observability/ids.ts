import { createHash } from "node:crypto";

const ZERO_TRACE_ID = "00000000000000000000000000000001";
const ZERO_SPAN_ID = "0000000000000001";

/** 32 lowercase hex chars, guaranteed non-zero per W3C Trace Context spec. */
export function deriveTraceId(seed: string): string {
  const hex = createHash("sha256").update(`pw:trace:v1:${seed}`, "utf8").digest("hex").slice(0, 32);
  return /^0+$/.test(hex) ? ZERO_TRACE_ID : hex;
}

/** 16 lowercase hex chars, guaranteed non-zero per W3C Trace Context spec. */
export function deriveSpanId(seed: string): string {
  const hex = createHash("sha256").update(`pw:span:v1:${seed}`, "utf8").digest("hex").slice(0, 16);
  return /^0+$/.test(hex) ? ZERO_SPAN_ID : hex;
}

/** Deterministic 16-char hash for score idempotency keys. */
export function hash16(seed: string): string {
  return createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 16);
}

/**
 * Exact BigInt nanosecond string from Date or epoch ms.
 * JS Number (Date.now() * 1e6) exceeds Number.MAX_SAFE_INTEGER.
 */
export function toUnixNanoString(ts: Date | number): string {
  const ms = ts instanceof Date ? ts.getTime() : ts;
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : Date.now();
  return (BigInt(safeMs) * 1_000_000n).toString();
}

export interface TraceIdSeedInput {
  rootRunId?: string | null;
  workflowRunId?: string | null;
  missionId?: string | null;
  heartbeatRunId?: string | null;
  contextId?: string | null;
  fallbackId: string;
}

function firstNonEmpty(values: Array<string | null | undefined>): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "unknown";
}

export function resolveTraceId(seeds: TraceIdSeedInput): string {
  const seed = firstNonEmpty([
    seeds.rootRunId,
    seeds.workflowRunId,
    seeds.missionId,
    seeds.heartbeatRunId,
    seeds.contextId,
    seeds.fallbackId,
  ]);
  return deriveTraceId(seed);
}

export function deriveWorkflowSpanId(workflowRunId: string): string {
  return deriveSpanId(`workflow:${workflowRunId}`);
}

export function deriveStepSpanId(stepRunId: string): string {
  return deriveSpanId(`step:${stepRunId}`);
}

export function deriveHeartbeatSpanId(heartbeatRunId: string): string {
  return deriveSpanId(`run:${heartbeatRunId}`);
}

export function deriveDecisionGateSpanId(
  gate: string,
  stepRunId: string,
  execGen: number,
  retryCount: number,
): string {
  return deriveSpanId(`llm:decision_gate:${gate}:${stepRunId}:${execGen}:${retryCount}`);
}

export function deriveLlmStructuredSpanId(callId: string): string {
  return deriveSpanId(`llm:structured:${callId}`);
}

export function deriveRecoveryAnalystSpanId(analysisId: string): string {
  return deriveSpanId(`llm:recovery_analyst:${analysisId}`);
}

export function deriveJudgmentSpanId(auditId: string): string {
  return deriveSpanId(`llm:judgment:${auditId}`);
}
