import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

vi.mock("../middleware/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock("../services/judgment/provider-config.js", () => ({
  resolveJudgmentProviderConfig: vi.fn(async () => ({ baseUrl: "http://mock", apiKey: "k", model: "m" })),
  resolveJudgmentModel: vi.fn((_cfg, m: string) => m),
}));
vi.mock("../services/workflow/decision-gate-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/workflow/decision-gate-store.js")>();
  return {
    ...actual,
    insertDecisionGateOutcome: vi.fn(async () => ({ id: "out-1", companyId: "co-1", idempotencyKey: "k", created: true, payload: {} })),
  };
});

import {
  deriveDecisionGateSpanId, deriveJudgmentSpanId, deriveStepSpanId, deriveTraceId, deriveWorkflowSpanId, flushObservability,
} from "../lib/observability/index.js";
import { createJudgmentService } from "../services/judgment/judgment-service.js";
import { createHttpDecisionGateProvider } from "../services/workflow/decision-gate-provider.js";
import { recordDecisionGateOutcome } from "../services/workflow/decision-gate-outcome-backprop.js";
import { executeLlmStructuredTool } from "../services/workflow/llm-structured-executor.js";
import { runRecoveryAnalysis } from "../services/recovery/recovery-analyst-run.js";
import { buildCheckpointEvidenceEnvelope } from "../services/workflow/checkpoint-evidence.js";

type CapturedReq = { url: string; body: Record<string, unknown> };
const captured: CapturedReq[] = [];
let mockSrv: { url: string; close: () => Promise<void> };
const ENV_KEYS = ["PAPERWORK_LANGFUSE_ENABLED", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "LANGFUSE_BASE_URL", "PAPERWORK_LANGFUSE_CAPTURE_CONTENT"] as const;
const savedEnv: Record<string, string | undefined> = {};

function extractSpans(): Array<Record<string, unknown>> {
  return captured
    .filter((r) => r.url === "/api/public/otel/v1/traces")
    .flatMap((r) => ((r.body.resourceSpans as Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }>)[0].scopeSpans[0].spans));
}

function getAttr(span: Record<string, unknown>, key: string): string | undefined {
  const attrs = span.attributes as Array<{ key: string; value: { stringValue?: string } }>;
  return attrs.find((a) => a.key === key)?.value.stringValue;
}

describe("P1-15 Track 2 direct LLM chokepoints & decision_gate_outcome E2E", () => {
  beforeAll(async () => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        captured.push({ url: req.url ?? "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        res.statusCode = 200;
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    mockSrv = {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
    };
  });

  afterAll(async () => { await mockSrv.close(); });

  beforeEach(() => {
    captured.length = 0;
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.PAPERWORK_LANGFUSE_ENABLED = "1";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-track2";
    process.env.LANGFUSE_SECRET_KEY = "sk-track2-secret";
    process.env.LANGFUSE_BASE_URL = mockSrv.url;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("covers Judgment (incl. hard secret originClass gate even when CAPTURE_CONTENT=1)", async () => {
    process.env.PAPERWORK_LANGFUSE_CAPTURE_CONTENT = "1";
    let defOrigin: "user" | "secret" = "user";
    let seq = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => [{
                id: "def-1", name: "gate_check", version: 2, providerId: "openai", modelId: "gpt-4o-mini",
                definition: { originClass: defOrigin, questions: [{ name: "q1", kind: "boolean", instructions: "ok?", criteria: "yes" }] },
              }],
            }),
          }),
        }),
      }),
      insert: () => ({ values: () => ({ returning: async () => [{ id: `audit-${++seq}` }] }) }),
    } as unknown as Db;

    const svc = createJudgmentService(db, {
      provider: {
        ask: vi.fn(async () => ({
          status: "ok" as const, modelVersion: "gpt-4o-mini-2024", attempts: 1, latencyMs: 40,
          usage: { inputTokens: 80, outputTokens: 20 },
          answers: [{ name: "q1", answer: true, confidence: 0.9, reason: "looks good" }],
        })),
      },
    });

    await svc.askJudgment({ companyId: "co-1", definitionName: "gate_check", contextType: "workflow_run", contextId: "wf-j1", state: { note: "public-data" } });
    defOrigin = "secret";
    await svc.askJudgment({ companyId: "co-1", definitionName: "gate_check", contextType: "workflow_run", contextId: "wf-j2", state: { rawSecret: "DO_NOT_LEAK" } });
    await flushObservability();

    const spans = extractSpans();
    expect(spans).toHaveLength(2);
    expect(spans[0].spanId).toBe(deriveJudgmentSpanId("audit-1"));
    expect(spans[0].parentSpanId).toBe(deriveWorkflowSpanId("wf-j1"));
    expect(getAttr(spans[1], "langfuse.observation.input")).toBe("[redacted:secret_origin]");
    expect(getAttr(spans[1], "langfuse.observation.output")).toBeUndefined();
    expect(JSON.stringify(spans[1])).not.toContain("DO_NOT_LEAK");
  });

  it("links DecisionGate Tier-2 generation spanId identically to decision_gate_outcome score observationId", async () => {
    const companyId = "00000000-0000-4000-8000-000000000010";
    const missionId = "00000000-0000-4000-8000-000000000020";
    const wfRunId = "00000000-0000-4000-8000-000000000030";
    const stepRunId = "00000000-0000-4000-8000-000000000040";
    const evidence = buildCheckpointEvidenceEnvelope({
      state: { companyId, missionId, workflowRunId: wfRunId, workflowStepRunId: stepRunId, stepId: "build", runStatus: "running", stepStatus: "failed", executionGeneration: 2 },
      attempts: { retryCount: 1 },
      error: { code: "transient", message: "timeout" },
    });
    const provider = createHttpDecisionGateProvider(
      { baseUrl: "http://127.0.0.1:9", apiKey: "sk-dg", model: "gpt-4o-mini", timeoutMs: 3000, providerId: "openai-compat:gpt-4o-mini" },
      {
        fetchImpl: vi.fn(async () => new Response(JSON.stringify({
          model: "gpt-4o-mini", usage: { prompt_tokens: 55, completion_tokens: 15 },
          choices: [{ message: { content: JSON.stringify({ action: "rerun_step", reason: "transient timeout", confidence: 0.85, backoffMinutes: null, proposedActionSummary: null, proposedOptions: null }) } }],
        }), { status: 200 })) as unknown as typeof fetch,
      },
    );

    const verdict = await provider.decide({ gate: "A", maxAttempts: 1, evidence, signal: new AbortController().signal });
    expect(verdict.action).toBe("rerun_step");

    const verdictEventId = "00000000-0000-4000-8000-000000000001";
    const createdAt = new Date(1_733_300_000_000);
    let callNum = 0;
    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: async () => (callNum++ === 0
              ? [{
                  id: verdictEventId, createdAt,
                  payload: {
                    schemaVersion: "dg.event.v1", gate: "A", signatureKey: "sig", evidenceHash: evidence.evidenceHash,
                    checkpoint: { companyId, missionId, workflowRunId: wfRunId, stepRunId, executionGeneration: 2, iterationIndex: 0, retryCount: 1 },
                    action: "rerun_step", actionParamsCanonical: null, decisionSource: "tier2", providerId: "openai-compat:gpt-4o-mini", sharpMode: "shadow",
                  },
                }]
              : []) }),
            limit: async () => {
              const idx = callNum++;
              if (idx === 1) return [{ id: wfRunId, status: "running", rootRunId: null, missionId }];
              if (idx === 2) return [{ id: stepRunId, status: "completed", executionGeneration: 2, iterationIndex: 0, retryCount: 2, metadata: { checkpointReopen: { schemaVersion: 1, action: "rerun_step", at: new Date(1_733_300_001_000).toISOString() } } }];
              return [];
            },
          }),
        }),
      }),
    } as unknown as Db;

    const settled = await recordDecisionGateOutcome(mockDb, { companyId, workflowRunId: wfRunId, stepRunId });
    expect(settled).toBe(1);
    await flushObservability();

    const expectedSpanId = deriveDecisionGateSpanId("A", stepRunId, 2, 1);
    const dgSpan = extractSpans().find((s) => s.name === "llm.decision_gate.A")!;
    expect(dgSpan.spanId).toBe(expectedSpanId);
    expect(dgSpan.parentSpanId).toBe(deriveStepSpanId(stepRunId));

    const score = captured.find((r) => r.url === "/api/public/scores" && r.body.name === "decision_gate_outcome")!.body;
    expect(score.traceId).toBe(deriveTraceId(wfRunId));
    expect(score.observationId).toBe(expectedSpanId);
    expect(score.value).toBe("success");
  });

  it("covers llm-structured and recovery-analyst (success + failure) stitched under workflowRunId", async () => {
    const res = await executeLlmStructuredTool({
      toolName: "extract_plan", companyId: "co-1", workflowRunId: "wf-struct-1", stepId: "plan",
      adapterConfig: { baseUrl: "http://127.0.0.1:9", apiKey: "sk-st", model: "gpt-4o" },
      parameters: { instruction: "Extract summary" },
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({
        model: "gpt-4o", usage: { prompt_tokens: 30, completion_tokens: 10 },
        choices: [{ message: { content: '{"summary":"done"}' } }],
      }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(res.status).toBe(200);

    let step = 0;
    const raDb = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => (step++ === 0 ? [] : []) }) }) }),
      insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: async () => [{ id: "ra-claim-1" }] }) }) }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    } as unknown as Db;

    const raRes = await runRecoveryAnalysis(raDb, { companyId: "co-1", missionId: "m-ra-1", workflowRunId: "wf-ra-1", stepRunId: "sr-ra-1" }, {
      modelConfig: { baseUrl: "http://127.0.0.1:9", apiKey: "sk-ra", model: "gpt-4o" },
      collectInput: async () => ({ failure: { fingerprint: "fp-1", errorCode: "timeout", status: "failed" }, target: { workflowRunId: "wf-ra-1" } }) as never,
      callModel: async () => { throw new Error("upstream_503"); },
    });
    expect(raRes.status).toBe("failed");
    await flushObservability();

    const spans = extractSpans();
    const structSpan = spans.find((s) => s.name === "llm.structured.extract_plan")!;
    expect(structSpan.traceId).toBe(deriveTraceId("wf-struct-1"));
    expect(structSpan.parentSpanId).toBe(deriveWorkflowSpanId("wf-struct-1"));

    const raSpan = spans.find((s) => s.name === "llm.recovery_analyst")!;
    expect(raSpan.traceId).toBe(deriveTraceId("wf-ra-1"));
    expect(raSpan.parentSpanId).toBe(deriveWorkflowSpanId("wf-ra-1"));
    expect((raSpan.status as { code: number }).code).toBe(2);
  });
});
