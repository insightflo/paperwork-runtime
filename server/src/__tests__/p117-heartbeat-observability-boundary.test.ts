import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerWarnMock } = vi.hoisted(() => ({
  loggerWarnMock: vi.fn(),
}));

vi.mock("../middleware/logger.js", () => ({
  logger: { warn: loggerWarnMock, info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/heartbeat-agent-cancellation.js", () => ({ publishHeartbeatRunStatus: vi.fn() }));
vi.mock("../services/heartbeat-finalization/shadow-writes.js", () => ({ recordHeartbeatTerminalOutcomeShadow: vi.fn() }));
vi.mock("../services/heartbeat-finalization/shadow-terminal-hook.js", () => ({ maybeRecordTerminalFinalization: vi.fn() }));
vi.mock("../services/paperwork-engine-heartbeat-shadow.js", () => ({ triggerShadowValidateHeartbeatTransition: vi.fn() }));

import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperwork/db";
import {
  deriveHeartbeatSpanId,
  deriveTraceId,
  getObservabilityExporter,
  LangfuseObservabilityExporter,
} from "../lib/observability/index.js";
import type { ObservableHeartbeatRun } from "../lib/observability/emitters.js";
import { notifyHeartbeatRunTerminalObservability, setHeartbeatRunStatus } from "../services/heartbeat-queue-lifecycle.js";

const ENV_KEYS = [
  "PAPERWORK_LANGFUSE_ENABLED",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_BASE_URL",
  "PAPERWORK_LANGFUSE_BATCH_SIZE",
] as const;

const savedEnv: Record<string, string | undefined> = {};

interface OtlpAttr {
  key: string;
  value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: OtlpAttr[];
}

function makeRun(overrides: Partial<ObservableHeartbeatRun> = {}): ObservableHeartbeatRun {
  const startedAt = new Date(1_733_400_000_000);
  const finishedAt = new Date(1_733_400_012_000);
  return {
    id: "ac4357b4-0000-4000-8000-000000000001",
    companyId: "company-p117",
    agentId: "agent-p117",
    issueId: "issue-inf-294",
    invocationSource: "assignment",
    triggerDetail: "issue_assigned",
    status: "succeeded",
    startedAt,
    finishedAt,
    createdAt: startedAt,
    error: null,
    errorCode: null,
    exitCode: 0,
    workflowStepRunId: null,
    usageJson: null,
    resultJson: null,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    contextSnapshot: {
      missionId: "mission-p117",
      paperclipExecutionTarget: { adapterType: "pi_local", provider: "ocx", model: "provider/model-example/glm-5.3-flash" },
    },
    ...overrides,
  };
}

function getAttr(span: OtlpSpan, key: string) {
  return span.attributes.find((a) => a.key === key)?.value;
}

function extractSpansFromFetchCalls(fetchMock: ReturnType<typeof vi.fn>): OtlpSpan[] {
  return fetchMock.mock.calls.flatMap(([, init]) => {
    const body = JSON.parse(String((init as RequestInit).body)) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }>;
    };
    return body.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
  });
}

function createHarness() {
  const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  const exporter = new LangfuseObservabilityExporter({ fetchFn: fetchMock as unknown as typeof fetch });
  vi.spyOn(getObservabilityExporter(), "enqueueSpan").mockImplementation((span) => exporter.enqueueSpan(span));
  return { fetchMock, exporter };
}

function createStatusDb(row: ObservableHeartbeatRun, asTx = false): Db {
  const base = asTx ? Object.create(PgTransaction.prototype) : {};
  return Object.assign(base, {
    update: () => ({ set: (patch: Record<string, unknown>) => ({ where: () => ({ returning: async () => [{ ...row, ...patch }] }) }) }),
    insert: () => ({ values: () => ({ onConflictDoNothing: async () => [] }) }),
  }) as Db;
}

describe("P1-17 heartbeat observability boundary & in-batch span coalescing", () => {
  beforeEach(() => {
    loggerWarnMock.mockReset();
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.PAPERWORK_LANGFUSE_ENABLED = "1";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-p117";
    process.env.LANGFUSE_SECRET_KEY = "sk-p117-secret";
    process.env.LANGFUSE_BASE_URL = "http://127.0.0.1:3999";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("1. coalesces same-batch terminalize (usageJson=null) + backfill (usageJson) into 1 enriched OTLP span", async () => {
    const { fetchMock, exporter } = createHarness();
    const runId = "ac4357b4-0000-4000-8000-000000000001";

    notifyHeartbeatRunTerminalObservability(makeRun({ id: runId, status: "succeeded", usageJson: null }));
    notifyHeartbeatRunTerminalObservability(
      makeRun({
        id: runId,
        status: "succeeded",
        usageJson: {
          inputTokens: 32801,
          outputTokens: 3435,
          cachedInputTokens: 126592,
          model: "provider/model-example/glm-5.3-flash",
          provider: "ocx",
          costUsd: 0.012,
        },
      }),
    );

    await exporter.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:3999/api/public/otel/v1/traces");
    expect((init.headers as Record<string, string>)["x-langfuse-ingestion-version"]).toBe("4");

    const spans = extractSpansFromFetchCalls(fetchMock);
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toBe("heartbeat.run");
    expect(span.traceId).toBe(deriveTraceId("mission-p117"));
    expect(span.spanId).toBe(deriveHeartbeatSpanId(runId));
    expect(getAttr(span, "gen_ai.usage.input_tokens")?.intValue).toBe("32801");
    expect(getAttr(span, "gen_ai.usage.output_tokens")?.intValue).toBe("3435");
    expect(getAttr(span, "gen_ai.request.model")?.stringValue).toBe("provider/model-example/glm-5.3-flash");
    expect(getAttr(span, "gen_ai.response.model")?.stringValue).toBe("provider/model-example/glm-5.3-flash");
    expect(getAttr(span, "langfuse.observation.cost_details")?.stringValue).toBe('{"total":0.012}');
    expect(JSON.parse(getAttr(span, "langfuse.observation.usage_details")?.stringValue ?? "{}")).toEqual({
      input: 32801,
      output: 3435,
      cache_read_input_tokens: 126592,
    });
  });

  it("2. converges cross-flush updates on identical deterministic (traceId, spanId) with full token/model/cost on flush #2", async () => {
    const { fetchMock, exporter } = createHarness();
    const runId = "ac4357b4-0000-4000-8000-000000000002";

    notifyHeartbeatRunTerminalObservability(makeRun({ id: runId, usageJson: null }));
    await exporter.flush();

    notifyHeartbeatRunTerminalObservability(
      makeRun({
        id: runId,
        usageJson: {
          inputTokens: 1500,
          outputTokens: 320,
          cachedInputTokens: 4096,
          model: "provider/model-example/glm-5.3-flash",
          provider: "ocx",
          costUsd: 0.0045,
        },
      }),
    );
    await exporter.flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const spans = extractSpansFromFetchCalls(fetchMock);
    expect(spans).toHaveLength(2);
    expect(spans[0]!.traceId).toBe(spans[1]!.traceId);
    expect(spans[0]!.spanId).toBe(spans[1]!.spanId);
    expect(getAttr(spans[0]!, "gen_ai.usage.input_tokens")).toBeUndefined();
    expect(getAttr(spans[1]!, "gen_ai.usage.input_tokens")?.intValue).toBe("1500");
    expect(getAttr(spans[1]!, "gen_ai.usage.output_tokens")?.intValue).toBe("320");
    expect(getAttr(spans[1]!, "gen_ai.request.model")?.stringValue).toBe("provider/model-example/glm-5.3-flash");
    expect(getAttr(spans[1]!, "langfuse.observation.cost_details")?.stringValue).toBe('{"total":0.0045}');
  });

  it("3. enriches adapter_type and fallback model/provider via contextSnapshotPatch without mutating input", async () => {
    const { fetchMock, exporter } = createHarness();
    const originalContext: Record<string, unknown> = { workflowRunId: "wf-patch-1", missionId: "m-patch-1" };
    const run = makeRun({
      id: "ac4357b4-0000-4000-8000-000000000003",
      contextSnapshot: originalContext,
      usageJson: { inputTokens: 42, outputTokens: 10 },
    });

    notifyHeartbeatRunTerminalObservability(run, {
      contextSnapshotPatch: {
        paperclipExecutionTarget: {
          adapterType: "codex_local",
          provider: "openai",
          model: "gpt-5.3-codex",
        },
      },
    });
    await exporter.flush();

    expect(originalContext).toEqual({ workflowRunId: "wf-patch-1", missionId: "m-patch-1" });
    expect("paperclipExecutionTarget" in (run.contextSnapshot ?? {})).toBe(false);

    const [span] = extractSpansFromFetchCalls(fetchMock);
    expect(getAttr(span!, "paperwork.adapter_type")?.stringValue).toBe("codex_local");
    expect(getAttr(span!, "gen_ai.system")?.stringValue).toBe("openai");
    expect(getAttr(span!, "gen_ai.request.model")?.stringValue).toBe("gpt-5.3-codex");
    expect(getAttr(span!, "gen_ai.response.model")?.stringValue).toBe("gpt-5.3-codex");
  });

  it("4. emits 0 spans for null/non-terminal runs and stays fail-open on malformed input", async () => {
    const { fetchMock, exporter } = createHarness();

    notifyHeartbeatRunTerminalObservability(null);
    notifyHeartbeatRunTerminalObservability(undefined);
    notifyHeartbeatRunTerminalObservability(makeRun({ status: "running" }));
    notifyHeartbeatRunTerminalObservability(makeRun({ status: "queued" }));
    await exporter.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    const badRun = makeRun({ id: "bad-run-1" });
    Object.defineProperty(badRun, "contextSnapshot", {
      get() {
        throw new Error("corrupt_snapshot");
      },
    });
    expect(() => notifyHeartbeatRunTerminalObservability(badRun)).not.toThrow();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "bad-run-1" }),
      "failed to emit heartbeat run observability",
    );
  });

  it("5. defers observability inside PgTransaction or deferObservability:true, preserves root-db emission, and emits post-commit", async () => {
    const { fetchMock, exporter } = createHarness();
    const txRun = makeRun({ id: "ac4357b4-0000-4000-8000-000000000005", status: "running" });

    await setHeartbeatRunStatus(createStatusDb(txRun, false), txRun.id, "cancelled", { errorCode: "cancelled" }, {
      expectedStatuses: ["running"],
      deferLiveEvent: true,
      deferObservability: true,
    });
    const txCancelled = await setHeartbeatRunStatus(createStatusDb(txRun, true), txRun.id, "cancelled", { errorCode: "cancelled" }, {
      expectedStatuses: ["running"],
      deferLiveEvent: true,
    });
    await exporter.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    const rootRun = makeRun({ id: "ac4357b4-0000-4000-8000-000000000006", status: "running" });
    await setHeartbeatRunStatus(createStatusDb(rootRun, false), rootRun.id, "cancelled", { errorCode: "cancelled" }, {
      expectedStatuses: ["running"],
      deferLiveEvent: true,
    });
    await exporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const rootSpans = extractSpansFromFetchCalls(fetchMock);
    expect(rootSpans).toHaveLength(1);
    expect(rootSpans[0]!.spanId).toBe(deriveHeartbeatSpanId(rootRun.id));
    expect(getAttr(rootSpans[0]!, "paperwork.status")?.stringValue).toBe("cancelled");

    fetchMock.mockClear();
    notifyHeartbeatRunTerminalObservability(txCancelled as unknown as ObservableHeartbeatRun);
    await exporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [postCommitSpan] = extractSpansFromFetchCalls(fetchMock);
    expect(postCommitSpan!.spanId).toBe(deriveHeartbeatSpanId(txRun.id));
    expect(getAttr(postCommitSpan!, "paperwork.status")?.stringValue).toBe("cancelled");
  });
});
