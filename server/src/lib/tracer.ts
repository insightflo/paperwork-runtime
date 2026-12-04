/**
 * OpenTelemetry tracer helper with optional Langfuse v4 OTLP bridge.
 *
 * Keeps `tracer` and `withSpan` 100% signature-compatible with all existing
 * callers and tests. Fast-path returns immediately when Langfuse is disabled.
 */

import {
  trace,
  SpanStatusCode,
  type Span,
  type Attributes,
  type AttributeValue,
} from "@opentelemetry/api";
import {
  deriveSpanId,
  enqueueObservabilitySpan,
  isLangfuseEnabled,
  resolveTraceId,
  type SpanAttributeInput,
} from "./observability/index.js";

const TRACER_NAME = "paperwork-server";

export const tracer = trace.getTracer(TRACER_NAME);

let spanCounter = 0;

function recordAttribute(target: SpanAttributeInput, key: string, value: AttributeValue | undefined): void {
  if (value === undefined) return;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    target[key] = value;
  } else if (Array.isArray(value)) {
    target[key] = JSON.stringify(value);
  }
}

function recordAttributes(target: SpanAttributeInput, attrs: Attributes): void {
  for (const [key, value] of Object.entries(attrs)) {
    recordAttribute(target, key, value);
  }
}

function wrapSpanForCapture(span: Span, collected: SpanAttributeInput): Span {
  return new Proxy(span, {
    get(target, prop) {
      if (prop === "setAttribute") {
        return (key: string, value: AttributeValue) => {
          recordAttribute(collected, key, value);
          return target.setAttribute(key, value);
        };
      }
      if (prop === "setAttributes") {
        return (attrs: Attributes) => {
          recordAttributes(collected, attrs);
          return target.setAttributes(attrs);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function strAttr(attrs: SpanAttributeInput, key: string): string | undefined {
  const val = attrs[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

/**
 * Decide whether a finished span should be suppressed from the Langfuse bridge.
 * Errors (`statusCode !== 1`) are never suppressed.
 */
export function shouldSkipLangfuseSpan(
  spanName: string,
  attrs: SpanAttributeInput,
  statusCode: 1 | 2,
): boolean {
  if (statusCode !== 1) return false;
  if (attrs["paperwork.observability.skip_if_ok"] === true) return true;
  if (spanName === "scheduler.claimAndWakeup" && attrs["scheduler.claimed_count"] === 0) return true;
  return false;
}

export async function withSpan<T>(
  spanName: string,
  attrs: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(spanName, { attributes: attrs }, async (span) => {
    const langfuseActive = isLangfuseEnabled();
    const startTimeMs = langfuseActive ? Date.now() : 0;
    const collected: SpanAttributeInput = {};
    if (langfuseActive) recordAttributes(collected, attrs);
    const exposedSpan = langfuseActive ? wrapSpanForCapture(span, collected) : span;

    let statusCode: 1 | 2 = 1;
    let statusMessage: string | undefined;
    try {
      const result = await fn(exposedSpan);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      statusCode = 2;
      statusMessage = err instanceof Error ? err.message : String(err);
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
      if (langfuseActive && !shouldSkipLangfuseSpan(spanName, collected, statusCode)) {
        spanCounter += 1;
        const fallbackSeed = `tracer:${spanName}:${startTimeMs}:${spanCounter}`;
        enqueueObservabilitySpan({
          traceId: resolveTraceId({
            rootRunId: strAttr(collected, "paperwork.root_run_id"),
            workflowRunId: strAttr(collected, "paperwork.workflow_run_id"),
            missionId: strAttr(collected, "paperwork.mission_id"),
            heartbeatRunId: strAttr(collected, "paperwork.heartbeat_run_id"),
            fallbackId: fallbackSeed,
          }),
          spanId: deriveSpanId(fallbackSeed),
          name: spanName,
          kind: 1,
          startTimeMs,
          endTimeMs: Date.now(),
          attributes: { "langfuse.observation.type": "span", ...collected },
          statusCode,
          ...(statusMessage ? { statusMessage } : {}),
        });
      }
    }
  });
}
