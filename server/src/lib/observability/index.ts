import {
  LangfuseObservabilityExporter,
  type LangfuseScorePayload,
  type SpanRecord,
} from "./exporter.js";

export {
  isLangfuseEnabled,
  readLangfuseConfig,
  type LangfuseConfig,
} from "./config.js";
export {
  deriveDecisionGateSpanId,
  deriveHeartbeatSpanId,
  deriveJudgmentSpanId,
  deriveLlmStructuredSpanId,
  deriveRecoveryAnalystSpanId,
  deriveSpanId,
  deriveStepSpanId,
  deriveTraceId,
  deriveWorkflowSpanId,
  hash16,
  resolveTraceId,
  toUnixNanoString,
  type TraceIdSeedInput,
} from "./ids.js";
export {
  redactAndCapField,
  SECRET_ORIGIN_REDACTED_MARKER,
  truncateUtf8Safe,
  type RedactFieldOptions,
} from "./redact.js";
export {
  buildOtlpTracePayload,
  encodeOtlpAttributes,
  LangfuseObservabilityExporter,
  type LangfuseScorePayload,
  type ObservabilityExporterOptions,
  type OtlpAttribute,
  type OtlpAttributeValue,
  type SpanAttributeInput,
  type SpanRecord,
} from "./exporter.js";

const sharedExporter = new LangfuseObservabilityExporter();

export function getObservabilityExporter(): LangfuseObservabilityExporter {
  return sharedExporter;
}

export function enqueueObservabilitySpan(span: SpanRecord): void {
  sharedExporter.enqueueSpan(span);
}

export function enqueueObservabilityScore(score: LangfuseScorePayload): void {
  sharedExporter.enqueueScore(score);
}

export function flushObservability(): Promise<void> {
  return sharedExporter.flush();
}

export function flushObservabilityOnShutdown(timeoutMs = 2_000): Promise<void> {
  return sharedExporter.flushOnShutdown(timeoutMs);
}
