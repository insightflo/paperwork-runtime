import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveHeartbeatSpanId,
  deriveTraceId,
  getObservabilityExporter,
  LangfuseObservabilityExporter,
} from "../lib/observability/index.js";
import { buildSlicePrompt, emitSliceTelemetry } from "../services/run-harness-telemetry.js";

const ENV_KEYS = [
  "PAPERWORK_LANGFUSE_ENABLED",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_BASE_URL",
] as const;

const savedEnv: Record<string, string | undefined> = {};

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  status?: { code: number; message?: string };
  attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number } }>;
}

const getAttr = (span: OtlpSpan, key: string) => span.attributes.find((a) => a.key === key)?.value;

function createObsHarness() {
  const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  const exporter = new LangfuseObservabilityExporter({ fetchFn: fetchMock as unknown as typeof fetch });
  vi.spyOn(getObservabilityExporter(), "enqueueSpan").mockImplementation((span) => exporter.enqueueSpan(span));
  const enqueueScoreSpy = vi.spyOn(getObservabilityExporter(), "enqueueScore").mockImplementation(() => {});
  return { fetchMock, exporter, enqueueScoreSpy };
}

function extractSpans(fetchMock: ReturnType<typeof vi.fn>): OtlpSpan[] {
  return fetchMock.mock.calls.flatMap(([, init]) => {
    const body = JSON.parse(String((init as RequestInit).body)) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }>;
    };
    return body.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
  });
}

describe("run-harness-telemetry", () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.PAPERWORK_LANGFUSE_ENABLED = "1";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-slice";
    process.env.LANGFUSE_SECRET_KEY = "sk-slice";
    process.env.LANGFUSE_BASE_URL = "http://127.0.0.1:3999";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("writes cost_events and emits Langfuse child GENERATION span for timed-out slice with partial usage", async () => {
    const { fetchMock, exporter, enqueueScoreSpy } = createObsHarness();
    const createEventIfAbsent = vi.fn(async () => ({ id: "cost-timeout-1" }));
    const parentRun = {
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-p116c",
      agentId: "agent-p116c",
      issueId: "issue-inf-301",
    };
    const sliceRunId = "22222222-2222-4222-8222-222222222222";
    const usage = { inputTokens: 18_500, outputTokens: 1_200, cachedInputTokens: 40_000 };

    emitSliceTelemetry({ createEventIfAbsent } as any, {
      run: parentRun,
      ctx: { missionId: "mission-inf-301", projectId: "proj-1" },
      agentId: parentRun.agentId,
      groupId: "grp-timeout",
      sliceId: "s1",
      sliceRunId,
      status: "failed",
      errorCode: "timeout",
      adapterType: "pi_local",
      pacingKey: { provider: "ocx", model: "provider/model-example/glm-5.3-flash" },
      startedAtMs: 1_733_400_000_000,
      finishedAtMs: 1_733_400_240_000,
      result: {
        exitCode: null,
        signal: "SIGTERM",
        timedOut: true,
        errorMessage: "Timed out after 240s",
        errorCode: "timeout",
        provider: "ocx",
        biller: "ocx",
        model: "provider/model-example/glm-5.3-flash",
        costUsd: 0.042,
        usage,
      },
      usage,
    });

    await exporter.flush();

    expect(createEventIfAbsent).toHaveBeenCalledTimes(1);
    expect(createEventIfAbsent).toHaveBeenCalledWith(
      "company-p116c",
      expect.objectContaining({
        heartbeatRunId: parentRun.id,
        billingCode: "run_harness_slice",
        automaticDedupeKey: `run-harness-slice:${parentRun.id}:grp-timeout:s1`,
        inputTokens: 18_500,
        outputTokens: 1_200,
        cachedInputTokens: 40_000,
        costCents: 4,
      }),
    );

    const spans = extractSpans(fetchMock);
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toBe("run_harness.slice");
    expect(span.traceId).toBe(deriveTraceId("mission-inf-301"));
    expect(span.spanId).toBe(deriveHeartbeatSpanId(sliceRunId));
    expect(span.parentSpanId).toBe(deriveHeartbeatSpanId(parentRun.id));
    expect(span.status).toEqual({ code: 2, message: "Timed out after 240s" });
    expect(getAttr(span, "langfuse.observation.type")?.stringValue).toBe("generation");
    expect(getAttr(span, "gen_ai.request.model")?.stringValue).toBe("provider/model-example/glm-5.3-flash");
    expect(getAttr(span, "gen_ai.usage.input_tokens")?.intValue).toBe("18500");
    expect(getAttr(span, "gen_ai.usage.output_tokens")?.intValue).toBe("1200");
    expect(JSON.parse(getAttr(span, "langfuse.observation.usage_details")?.stringValue ?? "{}")).toEqual({
      input: 18500,
      output: 1200,
      cache_read_input_tokens: 40000,
    });
    expect(getAttr(span, "paperwork.heartbeat_run_id")?.stringValue).toBe(parentRun.id);
    expect(getAttr(span, "paperwork.slice_group_id")?.stringValue).toBe("grp-timeout");
    expect(getAttr(span, "paperwork.slice_id")?.stringValue).toBe("s1");
    expect(getAttr(span, "paperwork.slice_status")?.stringValue).toBe("failed");
    expect(getAttr(span, "paperwork.error_code")?.stringValue).toBe("timeout");
    expect(enqueueScoreSpy).toHaveBeenCalledTimes(1);
    expect(enqueueScoreSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: `run-harness-slice:${parentRun.id}:grp-timeout:s1` }),
    );
  });

  it("emits child GENERATION + score cleanly for succeeded slice and no-ops safely when Langfuse disabled", async () => {
    const { fetchMock, exporter, enqueueScoreSpy } = createObsHarness();
    const createEventIfAbsent = vi.fn(async () => ({ id: "cost-ok-1" }));
    const parentRun = { id: "33333333-3333-4333-8333-333333333333", companyId: "c1", agentId: "a1" };
    const usage = { inputTokens: 500, outputTokens: 120, cachedInputTokens: 0 };

    emitSliceTelemetry({ createEventIfAbsent } as any, {
      run: parentRun,
      ctx: {},
      agentId: "a1",
      groupId: "g-ok",
      sliceId: "s2",
      sliceRunId: "44444444-4444-4444-8444-444444444444",
      status: "succeeded",
      errorCode: null,
      adapterType: "pi_local",
      pacingKey: { provider: "anthropic", model: "claude-sonnet-4-6" },
      startedAtMs: 1_733_400_000_000,
      finishedAtMs: 1_733_400_010_000,
      result: { exitCode: 0, signal: null, timedOut: false, summary: "done", usage },
      usage,
    });
    await exporter.flush();

    const [span] = extractSpans(fetchMock);
    expect(span!.traceId).toBe(deriveTraceId(parentRun.id));
    expect(span!.parentSpanId).toBe(deriveHeartbeatSpanId(parentRun.id));
    expect(span!.status).toEqual({ code: 1 });
    expect(getAttr(span!, "paperwork.slice_status")?.stringValue).toBe("succeeded");
    expect(enqueueScoreSpy).toHaveBeenCalledTimes(1);

    process.env.PAPERWORK_LANGFUSE_ENABLED = "0";
    fetchMock.mockClear();
    enqueueScoreSpy.mockClear();
    expect(() =>
      emitSliceTelemetry({ createEventIfAbsent } as any, {
        run: parentRun,
        ctx: {},
        agentId: "a1",
        groupId: "g-off",
        sliceId: "s3",
        sliceRunId: "55555555-5555-4555-8555-555555555555",
        status: "succeeded",
        errorCode: null,
        adapterType: "pi_local",
        pacingKey: {},
        startedAtMs: 1_733_400_000_000,
        finishedAtMs: 1_733_400_005_000,
        result: { exitCode: 0, signal: null, timedOut: false },
        usage: null,
      }),
    ).not.toThrow();
    await exporter.flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(enqueueScoreSpy).not.toHaveBeenCalled();
  });

  it("scopes automaticDedupeKey and score id by run.id and falls back blank errorMessage to errorCode/status", async () => {
    const { fetchMock, exporter, enqueueScoreSpy } = createObsHarness();
    const createEventIfAbsent = vi.fn(async () => ({ id: "cost-dedupe" }));
    const usage = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 };
    const base = {
      ctx: {},
      agentId: "a1",
      groupId: "shared-grp",
      sliceId: "s1",
      adapterType: "pi_local",
      pacingKey: {},
      startedAtMs: 1_733_400_000_000,
      finishedAtMs: 1_733_400_001_000,
      usage,
    };

    emitSliceTelemetry({ createEventIfAbsent } as any, {
      ...base,
      run: { id: "66666666-6666-4666-8666-666666666666", companyId: "c1" },
      sliceRunId: "77777777-7777-4777-8777-777777777777",
      status: "failed",
      errorCode: "adapter_crash",
      result: { exitCode: 1, signal: null, timedOut: false, errorMessage: "   \n\t", usage },
    });
    emitSliceTelemetry({ createEventIfAbsent } as any, {
      ...base,
      run: { id: "88888888-8888-4888-8888-888888888888", companyId: "c1" },
      sliceRunId: "99999999-9999-4999-8999-999999999999",
      status: "aborted",
      errorCode: null,
      result: { exitCode: null, signal: "SIGTERM", timedOut: false, errorMessage: "   ", usage },
    });
    await exporter.flush();

    expect(createEventIfAbsent).toHaveBeenNthCalledWith(
      1,
      "c1",
      expect.objectContaining({ automaticDedupeKey: "run-harness-slice:66666666-6666-4666-8666-666666666666:shared-grp:s1" }),
    );
    expect(createEventIfAbsent).toHaveBeenNthCalledWith(
      2,
      "c1",
      expect.objectContaining({ automaticDedupeKey: "run-harness-slice:88888888-8888-4888-8888-888888888888:shared-grp:s1" }),
    );
    expect(enqueueScoreSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: "run-harness-slice:66666666-6666-4666-8666-666666666666:shared-grp:s1" }),
    );
    expect(enqueueScoreSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: "run-harness-slice:88888888-8888-4888-8888-888888888888:shared-grp:s1" }),
    );
    const spans = extractSpans(fetchMock);
    expect(spans.map((s) => s.status)).toEqual([
      { code: 2, message: "adapter_crash" },
      { code: 2, message: "aborted" },
    ]);
  });

  it("includes targeted range-read guidance and nested CLI prohibition in buildSlicePrompt", () => {
    const prompt = buildSlicePrompt(
      { id: "s1", title: "Audit", prompt: "Inspect module", writeTargets: [] },
      "/tmp/scratch/s1",
    );
    expect(prompt).toContain("Prefer targeted rg/grep and line-range reads");
    expect(prompt).toContain("NEVER spawn raw agent CLIs like pi -p/codex/claude via bash.");
    expect(prompt).toContain("Allowed writeTargets: READ_ONLY (no workspace edits)");
    expect(prompt).toContain("Inspect module");
  });
});
