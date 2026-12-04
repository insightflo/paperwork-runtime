import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../middleware/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import {
  isLangfuseEnabled,
  LangfuseObservabilityExporter,
  readLangfuseConfig,
  type SpanRecord,
} from "../lib/observability/index.js";

const ENV_KEYS = [
  "PAPERWORK_LANGFUSE_ENABLED",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_BASE_URL",
  "LANGFUSE_HOST",
  "PAPERWORK_LANGFUSE_TIMEOUT_MS",
  "PAPERWORK_LANGFUSE_MAX_SPAN_QUEUE",
  "PAPERWORK_LANGFUSE_BATCH_SIZE",
] as const;

const savedEnv: Record<string, string | undefined> = {};

function makeSpan(i = 1, overrides: Partial<SpanRecord> = {}): SpanRecord {
  return {
    traceId: "11111111111111111111111111111111",
    spanId: `000000000000000${i}`.slice(-16),
    name: `test.span.${i}`,
    kind: 3,
    startTimeMs: 1_700_000_000_000 + i,
    endTimeMs: 1_700_000_000_100 + i,
    attributes: {
      "langfuse.observation.type": "generation",
      "langfuse.session.id": "mission-1",
      "langfuse.user.id": "company-1",
      "gen_ai.request.model": "ocx/custom-v1",
      "langfuse.observation.usage_details": JSON.stringify({ input: 120, output: 30, cache_read_input_tokens: 40 }),
      "langfuse.observation.cost_details": JSON.stringify({ total: 0.0042 }),
    },
    statusCode: 1,
    ...overrides,
  };
}

async function startMockServer(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

async function getClosedLoopbackUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${addr.port}`;
}

describe("P1-15 Langfuse OTLP/HTTP JSON exporter", () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("(a) unconfigured env is strict no-op: 0 network calls and 0 warnings", async () => {
    const fetchSpy = vi.fn();
    const warnSpy = vi.fn();
    const exporter = new LangfuseObservabilityExporter({ fetchFn: fetchSpy as unknown as typeof fetch, warnFn: warnSpy });

    expect(isLangfuseEnabled()).toBe(false);
    exporter.enqueueSpan(makeSpan());
    exporter.enqueueScore({ id: "s1", traceId: "11111111111111111111111111111111", name: "qa_verdict", value: "pass", dataType: "CATEGORICAL" });
    await exporter.flush();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("(b) keys+URL present with ENABLED unset or false/0 stays 100% OFF; HOST fallback & BASE_URL precedence", async () => {
    process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-lf-test-secret";
    process.env.LANGFUSE_HOST = "http://127.0.0.1:3000/";

    const fetchSpy = vi.fn();
    const warnSpy = vi.fn();
    const exporter = new LangfuseObservabilityExporter({ fetchFn: fetchSpy as unknown as typeof fetch, warnFn: warnSpy });

    expect(isLangfuseEnabled()).toBe(false);
    exporter.enqueueSpan(makeSpan());
    await exporter.flush();

    for (const disabledVal of ["false", "0"]) {
      process.env.PAPERWORK_LANGFUSE_ENABLED = disabledVal;
      expect(isLangfuseEnabled()).toBe(false);
      exporter.enqueueSpan(makeSpan());
      await exporter.flush();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    process.env.PAPERWORK_LANGFUSE_ENABLED = "true";
    expect(readLangfuseConfig().baseUrl).toBe("http://127.0.0.1:3000");
    process.env.LANGFUSE_BASE_URL = "https://lf.example.com/sub/";
    expect(readLangfuseConfig().baseUrl).toBe("https://lf.example.com/sub");
  });

  it("(c) ECONNREFUSED fails open with 0 unhandled rejections and throttles warnings (max 1 per cooldown)", async () => {
    const closedUrl = await getClosedLoopbackUrl();
    process.env.PAPERWORK_LANGFUSE_ENABLED = "1";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-refused";
    process.env.LANGFUSE_SECRET_KEY = "sk-lf-supersecret-never-log";
    process.env.LANGFUSE_BASE_URL = closedUrl;

    let now = 1_000_000;
    const warnCalls: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const exporter = new LangfuseObservabilityExporter({
      warnCooldownMs: 300_000,
      nowFn: () => now,
      warnFn: (obj, msg) => warnCalls.push({ obj, msg }),
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      for (let i = 0; i < 5; i++) {
        exporter.enqueueSpan(makeSpan(i + 1));
        await exporter.flush();
        now += 1_000;
      }
      expect(unhandled).toHaveLength(0);
      expect(warnCalls).toHaveLength(1);
      expect(JSON.stringify(warnCalls)).not.toContain("sk-lf-supersecret-never-log");

      now += 300_001;
      exporter.enqueueSpan(makeSpan(6));
      await exporter.flush();
      expect(warnCalls).toHaveLength(2);
      expect(warnCalls[1].obj.suppressedWarnings).toBe(4);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("(d) handles HTTP 500, timeout, queue overflow (600 > 512), and bounded flushOnShutdown(200)", async () => {
    let mode: "500" | "hang" | "ok" = "500";
    const receivedSpans: unknown[] = [];
    const srv = await startMockServer((req, body, res) => {
      if (mode === "500") {
        res.statusCode = 500;
        res.end("err");
        return;
      }
      if (mode === "hang") return; // intentionally keep open
      const parsed = JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> };
      receivedSpans.push(...parsed.resourceSpans[0].scopeSpans[0].spans);
      res.statusCode = 200;
      res.end("{}");
    });

    try {
      process.env.PAPERWORK_LANGFUSE_ENABLED = "1";
      process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-test";
      process.env.LANGFUSE_SECRET_KEY = "sk-lf-secret-value";
      process.env.LANGFUSE_BASE_URL = srv.url;
      process.env.PAPERWORK_LANGFUSE_TIMEOUT_MS = "500";

      const warnings: Record<string, unknown>[] = [];
      const exporter = new LangfuseObservabilityExporter({
        warnCooldownMs: 300_000,
        warnFn: (obj) => warnings.push(obj),
      });

      exporter.enqueueSpan(makeSpan(1));
      await exporter.flush();
      expect(warnings.some((w) => w.status === 500)).toBe(true);

      mode = "ok";
      for (let i = 1; i <= 600; i++) exporter.enqueueSpan(makeSpan(i, { name: `span.${i}` }));
      await exporter.flush();
      expect(receivedSpans).toHaveLength(512);
      expect((receivedSpans[0] as { name: string }).name).toBe("span.89");
      expect((receivedSpans[511] as { name: string }).name).toBe("span.600");

      mode = "hang";
      exporter.enqueueSpan(makeSpan(999));
      const t0 = Date.now();
      await exporter.flushOnShutdown(200);
      expect(Date.now() - t0).toBeLessThan(480);
    } finally {
      await srv.close();
    }
  });

  it("(e) sends valid OTLP/HTTP JSON traces and /api/public/scores to loopback mock", async () => {
    const requests: Array<{ url: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> }> = [];
    const srv = await startMockServer((req, body, res) => {
      requests.push({ url: req.url ?? "", headers: req.headers, body: JSON.parse(body) as Record<string, unknown> });
      res.statusCode = 200;
      res.end('{"accepted":true}');
    });

    try {
      process.env.PAPERWORK_LANGFUSE_ENABLED = "true";
      process.env.LANGFUSE_PUBLIC_KEY = "pk-live-1";
      process.env.LANGFUSE_SECRET_KEY = "sk-live-secret";
      process.env.LANGFUSE_BASE_URL = srv.url;

      const exporter = new LangfuseObservabilityExporter();
      exporter.enqueueSpan(makeSpan(7, { parentSpanId: "aaaaaaaaaaaaaaaa" }));
      exporter.enqueueScore({
        id: "dg-outcome:ev-1",
        traceId: "11111111111111111111111111111111",
        observationId: "0000000000000007",
        name: "decision_gate_outcome",
        value: "success",
        dataType: "CATEGORICAL",
        comment: "ok",
      });
      await exporter.flush();

      expect(requests).toHaveLength(2);
      const expectedAuth = `Basic ${Buffer.from("pk-live-1:sk-live-secret").toString("base64")}`;

      const traceReq = requests[0];
      expect(traceReq.url).toBe("/api/public/otel/v1/traces");
      expect(traceReq.headers["content-type"]).toBe("application/json");
      expect(traceReq.headers.authorization).toBe(expectedAuth);
      expect(traceReq.headers["x-langfuse-ingestion-version"]).toBe("4");

      const rs = (traceReq.body.resourceSpans as Array<Record<string, unknown>>)[0];
      const resAttrs = (rs.resource as { attributes: Array<{ key: string; value: { stringValue?: string } }> }).attributes;
      expect(resAttrs.find((a) => a.key === "service.name")?.value.stringValue).toBe("paperwork-server");

      const span = ((rs.scopeSpans as Array<{ spans: Array<Record<string, unknown>> }>)[0]).spans[0];
      expect(span.startTimeUnixNano).toBe("1700000000007000000");
      expect(span.endTimeUnixNano).toBe("1700000000107000000");
      expect(span.parentSpanId).toBe("aaaaaaaaaaaaaaaa");
      const spanAttrs = span.attributes as Array<{ key: string; value: { stringValue?: string } }>;
      expect(spanAttrs.find((a) => a.key === "langfuse.observation.cost_details")?.value.stringValue).toBe('{"total":0.0042}');

      const scoreReq = requests[1];
      expect(scoreReq.url).toBe("/api/public/scores");
      expect(scoreReq.headers.authorization).toBe(expectedAuth);
      expect(scoreReq.body).toMatchObject({
        id: "dg-outcome:ev-1",
        observationId: "0000000000000007",
        name: "decision_gate_outcome",
        value: "success",
        dataType: "CATEGORICAL",
      });
    } finally {
      await srv.close();
    }
  });
});
