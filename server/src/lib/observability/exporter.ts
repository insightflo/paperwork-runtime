import { logger } from "../../middleware/logger.js";
import { readLangfuseConfig, type LangfuseConfig } from "./config.js";
import { toUnixNanoString } from "./ids.js";
import { redactAndCapField } from "./redact.js";

export type OtlpAttributeValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number };

export interface OtlpAttribute {
  key: string;
  value: OtlpAttributeValue;
}

export type SpanAttributeInput = Record<string, string | number | boolean | undefined | null>;

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 1 | 3;
  startTimeMs: number | Date;
  endTimeMs: number | Date;
  attributes: SpanAttributeInput;
  statusCode: 1 | 2;
  statusMessage?: string;
}

export interface LangfuseScorePayload {
  id: string;
  traceId: string;
  observationId?: string;
  name: string;
  value: number | string;
  dataType: "NUMERIC" | "CATEGORICAL" | "BOOLEAN";
  comment?: string;
}

export interface ObservabilityExporterOptions {
  getConfig?: () => LangfuseConfig;
  fetchFn?: typeof fetch;
  warnCooldownMs?: number;
  overflowWarnCooldownMs?: number;
  warnFn?: (obj: Record<string, unknown>, msg: string) => void;
  nowFn?: () => number;
  serviceVersion?: string;
  deploymentEnv?: string;
}

const DEFAULT_WARN_COOLDOWN_MS = 300_000;
const DEFAULT_OVERFLOW_WARN_COOLDOWN_MS = 60_000;

export function encodeOtlpAttributes(attrs: SpanAttributeInput): OtlpAttribute[] {
  const encoded: OtlpAttribute[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string") encoded.push({ key, value: { stringValue: value } });
    else if (typeof value === "boolean") encoded.push({ key, value: { boolValue: value } });
    else if (typeof value === "number" && Number.isFinite(value)) {
      encoded.push({ key, value: Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value } });
    }
  }
  return encoded;
}

export function buildOtlpTracePayload(spans: SpanRecord[], serviceVersion: string, deploymentEnv: string) {
  return {
    resourceSpans: [{
      resource: {
        attributes: encodeOtlpAttributes({
          "service.name": "paperwork-server",
          "service.version": serviceVersion,
          "deployment.environment": deploymentEnv,
        }),
      },
      scopeSpans: [{
        scope: { name: "paperwork-observability", version: "1.0.0" },
        spans: spans.map((span) => {
          const startMs = span.startTimeMs instanceof Date ? span.startTimeMs.getTime() : span.startTimeMs;
          const rawEndMs = span.endTimeMs instanceof Date ? span.endTimeMs.getTime() : span.endTimeMs;
          const endMs = Number.isFinite(rawEndMs) && rawEndMs >= startMs ? rawEndMs : startMs;
          const safeMsg = span.statusCode === 2 && span.statusMessage
            ? redactAndCapField(span.statusMessage, { maxBytes: 1024 })
            : undefined;
          return {
            traceId: span.traceId,
            spanId: span.spanId,
            ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
            name: span.name,
            kind: span.kind,
            startTimeUnixNano: toUnixNanoString(startMs),
            endTimeUnixNano: toUnixNanoString(endMs),
            attributes: encodeOtlpAttributes(span.attributes),
            status: span.statusCode === 2 && safeMsg ? { code: 2, message: safeMsg } : { code: span.statusCode },
          };
        }),
      }],
    }],
  };
}

export class LangfuseObservabilityExporter {
  private readonly getConfig: () => LangfuseConfig;
  private readonly fetchFn: typeof fetch;
  private readonly warnCooldownMs: number;
  private readonly overflowWarnCooldownMs: number;
  private readonly warnFn: (obj: Record<string, unknown>, msg: string) => void;
  private readonly nowFn: () => number;
  private readonly serviceVersion: string;
  private readonly deploymentEnv: string;

  private readonly spanQueue: SpanRecord[] = [];
  private readonly scoreQueue: LangfuseScorePayload[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private activeFlush: Promise<void> | null = null;
  private lastTransportWarnAt = -Infinity;
  private suppressedTransportWarns = 0;
  private lastOverflowWarnAt = -Infinity;
  private droppedSinceOverflowWarn = 0;

  constructor(options: ObservabilityExporterOptions = {}) {
    this.getConfig = options.getConfig ?? (() => readLangfuseConfig());
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.warnCooldownMs = options.warnCooldownMs ?? DEFAULT_WARN_COOLDOWN_MS;
    this.overflowWarnCooldownMs = options.overflowWarnCooldownMs ?? DEFAULT_OVERFLOW_WARN_COOLDOWN_MS;
    this.warnFn = options.warnFn ?? ((obj, msg) => logger.warn(obj, msg));
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.serviceVersion = options.serviceVersion ?? process.env.npm_package_version ?? "0.3.2";
    this.deploymentEnv = options.deploymentEnv ?? process.env.NODE_ENV ?? "development";
  }

  enqueueSpan(span: SpanRecord): void {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;
    const existingIdx = this.spanQueue.findIndex(
      (queued) => queued.traceId === span.traceId && queued.spanId === span.spanId,
    );
    if (existingIdx !== -1) {
      this.spanQueue[existingIdx] = span;
      this.ensureFlushTimer(cfg.flushIntervalMs);
      return;
    }
    this.pushBounded(this.spanQueue, span, cfg.maxSpanQueue, "spans", cfg.flushIntervalMs);
  }

  enqueueScore(score: LangfuseScorePayload): void {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;
    this.pushBounded(this.scoreQueue, score, cfg.maxScoreQueue, "scores", cfg.flushIntervalMs);
  }

  async flush(): Promise<void> {
    while (this.activeFlush) await this.activeFlush;
    if (this.spanQueue.length === 0 && this.scoreQueue.length === 0) {
      this.stopFlushTimer();
      return;
    }
    const run = this.drainQueues().finally(() => {
      if (this.activeFlush === run) this.activeFlush = null;
    });
    this.activeFlush = run;
    await run;
  }

  async flushOnShutdown(timeoutMs = 2_000): Promise<void> {
    this.stopFlushTimer();
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      this.spanQueue.length = 0;
      this.scoreQueue.length = 0;
      return;
    }
    if (this.spanQueue.length === 0 && this.scoreQueue.length === 0 && !this.activeFlush) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.flush().catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(1, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private pushBounded<T>(queue: T[], item: T, maxSize: number, kind: "spans" | "scores", flushIntervalMs: number): void {
    if (queue.length >= maxSize) {
      queue.shift();
      this.droppedSinceOverflowWarn += 1;
      const now = this.nowFn();
      if (now - this.lastOverflowWarnAt >= this.overflowWarnCooldownMs) {
        const droppedCount = this.droppedSinceOverflowWarn;
        this.lastOverflowWarnAt = now;
        this.droppedSinceOverflowWarn = 0;
        this.warnFn({ queue: kind, droppedCount }, "Langfuse observability queue overflow; dropped oldest");
      }
    }
    queue.push(item);
    this.ensureFlushTimer(flushIntervalMs);
  }

  private ensureFlushTimer(flushIntervalMs: number): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setInterval(() => { void this.flush().catch(() => {}); }, flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private stopFlushTimer(): void {
    if (this.flushTimer === null) return;
    clearInterval(this.flushTimer);
    this.flushTimer = null;
  }

  private warnTransportFailure(details: Record<string, unknown>): void {
    const now = this.nowFn();
    if (now - this.lastTransportWarnAt < this.warnCooldownMs) {
      this.suppressedTransportWarns += 1;
      return;
    }
    const suppressed = this.suppressedTransportWarns;
    this.lastTransportWarnAt = now;
    this.suppressedTransportWarns = 0;
    this.warnFn(
      { ...details, ...(suppressed > 0 ? { suppressedWarnings: suppressed } : {}) },
      "Langfuse observability export failed (fail-open)",
    );
  }

  private async drainQueues(): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      this.spanQueue.length = 0;
      this.scoreQueue.length = 0;
      this.stopFlushTimer();
      return;
    }
    while (this.spanQueue.length > 0) {
      const batch = this.spanQueue.splice(0, cfg.batchSize);
      await this.sendJson(
        cfg,
        `${cfg.baseUrl}/api/public/otel/v1/traces`,
        buildOtlpTracePayload(batch, this.serviceVersion, this.deploymentEnv),
        { "x-langfuse-ingestion-version": "4" },
        "traces",
      );
    }
    while (this.scoreQueue.length > 0) {
      const score = this.scoreQueue.shift()!;
      const safeComment = score.comment ? redactAndCapField(score.comment, { maxBytes: 1024 }) : undefined;
      await this.sendJson(
        cfg,
        `${cfg.baseUrl}/api/public/scores`,
        { ...score, ...(safeComment ? { comment: safeComment } : {}) },
        {},
        "scores",
      );
    }
    if (this.spanQueue.length === 0 && this.scoreQueue.length === 0) this.stopFlushTimer();
  }

  private async sendJson(
    cfg: LangfuseConfig,
    url: string,
    body: unknown,
    extraHeaders: Record<string, string>,
    target: "traces" | "scores",
  ): Promise<void> {
    const auth = Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`, "utf8").toString("base64");
    try {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Basic ${auth}`, ...extraHeaders },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs),
        redirect: "error",
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        this.warnTransportFailure({ target, status: res.status });
      }
    } catch (err) {
      const errorName = err instanceof Error ? err.name : "Error";
      const cause = err && typeof err === "object" ? (err as { code?: unknown; cause?: { code?: unknown } }) : undefined;
      const errorCode = typeof cause?.code === "string"
        ? cause.code
        : typeof cause?.cause?.code === "string"
          ? cause.cause.code
          : undefined;
      this.warnTransportFailure({ target, errorName, ...(errorCode ? { errorCode } : {}) });
    }
  }
}
