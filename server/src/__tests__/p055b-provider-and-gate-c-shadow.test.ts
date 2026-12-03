import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, missions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildCheckpointEvidenceEnvelope } from "../services/workflow/checkpoint-evidence.js";
import { evaluateDecisionGate } from "../services/workflow/decision-gate-plugin.js";
import { createHttpDecisionGateProvider, resolveDecisionGateProviderConfig } from "../services/workflow/decision-gate-provider.js";
import { buildGateCEvidenceForStep, observeGateCShadowForRun } from "../services/workflow/decision-gate-gate-c-shadow.js";
import { settleDeadlockFailureCascade, settleStuckFailureCascade } from "../services/workflow/failure-cascade-finalization.js";
import {
  DECISION_GATE_LAYER, DECISION_GATE_VERDICT_EVENT_TYPE,
  insertDecisionGateOutcome, insertDecisionGateVerdict,
} from "../services/workflow/decision-gate-store.js";
import { extractDecisionGateSignatureFromEnvelope } from "../services/workflow/decision-gate-signature.js";
import { decisionGateVerdictPayloadSchema } from "../services/workflow/decision-gate-promotion.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p055b-gatec-");
  db = createDb(embedded.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end(); await embedded?.cleanup(); });
beforeEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const mkEvidence = () => buildCheckpointEvidenceEnvelope({
  toolResult: { data: { checks: [{ id: "schema", ok: false }] } },
  error: { code: "COLLECT_HTTP_404", message: null, category: "collect_source" },
  state: {
    companyId: randomUUID(), missionId: randomUUID(), workflowRunId: randomUUID(),
    workflowStepRunId: randomUUID(), stepId: "collect", runStatus: "running", stepStatus: "failed", executionGeneration: 1,
  },
  attempts: { retryCount: 0 },
});

const okChatResponse = (verdict: Record<string, unknown>) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) }, finish_reason: "stop" }] }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });

async function seedDeferredRun(failedMetadata?: Record<string, unknown>) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
  const workflowId = randomUUID(), workflowRunId = randomUUID(), failedStepId = randomUUID(), pendingStepId = randomUUID();
  const now = new Date();

  await db.insert(companies).values({ id: companyId, name: "GateC Co", issuePrefix: companyId.replace(/-/g, "").slice(0, 10) });
  await db.insert(agents).values({ id: agentId, companyId, name: "gatec-agent" });
  await db.insert(missions).values({ id: missionId, companyId, title: "GateC", status: "active", ownerAgentId: agentId });
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: "wf",
    stepsJson: [
      { id: "collect", name: "Collect", type: "tool", toolName: "http_fetch" },
      { id: "summarize", name: "Summarize", type: "agent", assigneeAgentId: agentId, dependencies: ["collect"] },
    ],
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId, companyId, missionId, workflowId, status: "running", input: {}, triggeredBy: agentId, startedAt: now,
  });
  await db.insert(workflowStepRuns).values([
    {
      id: failedStepId, workflowRunId, stepId: "collect", status: "failed",
      executionGeneration: 1, retryCount: 0, iterationIndex: 0, completedAt: now,
      metadata: failedMetadata ?? {
        toolResult: { failure: { code: "COLLECT_HTTP_404", category: "collect_source" }, data: { checks: [{ id: "schema", ok: false }] } },
      },
    },
    { id: pendingStepId, workflowRunId, stepId: "summarize", status: "pending", executionGeneration: 1, retryCount: 0, iterationIndex: 0 },
  ]);

  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, workflowRunId));
  const steps = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, workflowRunId));
  return {
    companyId, missionId, workflowRunId, failedStepId, pendingStepId, now, run: run!,
    failedStep: steps.find((s) => s.id === failedStepId)!, pendingStep: steps.find((s) => s.id === pendingStepId)!, steps,
  };
}

function stubGateCEnv(missionId: string, mode?: "shadow" | "on") {
  vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", missionId);
  if (mode) {
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PLUGIN_MODE", mode);
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", mode);
  }
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL", "https://llm.example.test/v1");
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY", "unit-test-key");
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_MODEL", "m1");
}

describe("P0-55b Step 2: model-agnostic DecisionGateProvider", () => {
  it("resolves dedicated and fallback env vars, clamps timeout, and rejects unsafe configs", () => {
    expect(resolveDecisionGateProviderConfig({})).toBeNull();
    expect(resolveDecisionGateProviderConfig({
      PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL: "https://llm.example.test/v1/",
      PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY: "test-key-secret-123",
      PAPERCLIP_DECISION_GATE_PROVIDER_MODEL: "any-model-x",
      PAPERCLIP_DECISION_GATE_TIMEOUT_MS: "500",
    })).toMatchObject({ baseUrl: "https://llm.example.test/v1", model: "any-model-x", timeoutMs: 1_000, providerId: "openai-compat:any-model-x" });

    expect(resolveDecisionGateProviderConfig({
      PAPERCLIP_LLM_STRUCTURED_BASE_URL: "http://127.0.0.1:8080/v1",
      PAPERCLIP_LLM_STRUCTURED_API_KEY: "fallback-key",
      PAPERCLIP_LLM_STRUCTURED_MODEL: "local-qwen",
      PAPERCLIP_DECISION_GATE_TIMEOUT_MS: "999999",
    })).toMatchObject({ baseUrl: "http://127.0.0.1:8080/v1", model: "local-qwen", timeoutMs: 30_000 });

    const badEnvs: Array<NodeJS.ProcessEnv> = [
      { PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL: "https://u:p@llm.test/v1", PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY: "k", PAPERCLIP_DECISION_GATE_PROVIDER_MODEL: "m" },
      { PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL: "https://llm.test/v1?x=1", PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY: "k", PAPERCLIP_DECISION_GATE_PROVIDER_MODEL: "m" },
      { PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL: "file:///etc/passwd", PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY: "k", PAPERCLIP_DECISION_GATE_PROVIDER_MODEL: "m" },
      { PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL: "https://llm.test/v1", PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY: "k\nX: y", PAPERCLIP_DECISION_GATE_PROVIDER_MODEL: "m" },
      { PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL: "https://llm.test/secretkey", PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY: "secretkey", PAPERCLIP_DECISION_GATE_PROVIDER_MODEL: "m" },
    ];
    for (const bad of badEnvs) expect(resolveDecisionGateProviderConfig(bad)).toBeNull();
  });

  it("handles valid verdicts and fails closed to escalate on HTTP 500, timeout abort, bad JSON/action, and key reflection", async () => {
    const cfg = {
      baseUrl: "https://llm.example.test/v1", apiKey: "super-secret-api-key-999",
      model: "model-v1", timeoutMs: 5_000, providerId: "openai-compat:model-v1",
    };
    const okProvider = createHttpDecisionGateProvider(cfg, {
      fetchImpl: vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "transient 404", confidence: 0.9 })),
    });
    expect(await evaluateDecisionGate({ gate: "C", evidence: mkEvidence(), provider: okProvider, maxAttempts: 5, mode: "shadow" }))
      .toMatchObject({ action: "rerun_step", reason: "transient 404", confidence: 0.9, shadow: true });

    const err500 = createHttpDecisionGateProvider(cfg, { fetchImpl: vi.fn(async () => new Response("err", { status: 500 })) });
    expect((await evaluateDecisionGate({ gate: "C", evidence: mkEvidence(), provider: err500, maxAttempts: 5, mode: "shadow" })).action).toBe("escalate");

    const slow = createHttpDecisionGateProvider(cfg, {
      fetchImpl: vi.fn((_url, init) => new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")), { once: true });
      })),
    });
    expect((await evaluateDecisionGate({ gate: "C", evidence: mkEvidence(), provider: slow, maxAttempts: 5, mode: "shadow", timeoutMs: 25 })).action).toBe("escalate");

    const badJson = createHttpDecisionGateProvider(cfg, { fetchImpl: vi.fn(async () => new Response("{not-json", { status: 200 })) });
    expect((await evaluateDecisionGate({ gate: "C", evidence: mkEvidence(), provider: badJson, maxAttempts: 5, mode: "shadow" })).action).toBe("escalate");

    const badAction = createHttpDecisionGateProvider(cfg, { fetchImpl: vi.fn(async () => okChatResponse({ action: "delete_all", reason: "nope" })) });
    expect((await evaluateDecisionGate({ gate: "C", evidence: mkEvidence(), provider: badAction, maxAttempts: 5, mode: "shadow" })).action).toBe("escalate");

    const reflected = createHttpDecisionGateProvider(cfg, {
      fetchImpl: vi.fn(async () => okChatResponse({ action: "continue", reason: `leaked ${cfg.apiKey}` })),
    });
    expect((await evaluateDecisionGate({ gate: "C", evidence: mkEvidence(), provider: reflected, maxAttempts: 5, mode: "shadow" })).action).toBe("escalate");
  });

  it("emits OpenAI strict:true schema with all properties required and normalizes nullable/empty optional fields", async () => {
    const cfg = { baseUrl: "https://llm.example.test/v1", apiKey: "strict-key", model: "m1", timeoutMs: 5_000, providerId: "openai-compat:m1" };
    let capturedBody: Record<string, unknown> | null = null;
    const runWith = (verdict: Record<string, unknown>) => evaluateDecisionGate({
      gate: "C", evidence: mkEvidence(), maxAttempts: 5, mode: "shadow",
      provider: createHttpDecisionGateProvider(cfg, {
        fetchImpl: vi.fn(async (_u, init) => {
          capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return okChatResponse(verdict);
        }),
      }),
    });

    const resNull = await runWith({ action: "rerun_step", reason: "nullable ok", confidence: null, backoffMinutes: null, proposedActionSummary: null });
    expect(resNull).toMatchObject({ action: "rerun_step", reason: "nullable ok", shadow: true });
    expect([resNull.confidence, resNull.backoffMinutes, resNull.proposedActionSummary]).toEqual([undefined, undefined, undefined]);

    const js = (capturedBody as { response_format?: { json_schema?: { strict?: boolean; schema?: { required?: string[]; properties?: Record<string, Record<string, unknown>> } } } } | null)?.response_format?.json_schema;
    expect(js?.strict).toBe(true);
    const propKeys = Object.keys(js?.schema?.properties ?? {});
    expect(js?.schema?.required).toEqual(expect.arrayContaining(propKeys));
    expect(js?.schema?.required).toHaveLength(propKeys.length);
    for (const k of ["reason", "confidence", "backoffMinutes", "proposedActionSummary"]) expect(Object.keys(js?.schema?.properties?.[k] ?? {})).toEqual(["type"]);

    for (const blank of ["", "   "]) {
      const r = await runWith({ action: "continue", reason: "blank summary ok", confidence: null, backoffMinutes: null, proposedActionSummary: blank });
      expect(r).toMatchObject({ action: "continue", reason: "blank summary ok" });
      expect(r.proposedActionSummary).toBeUndefined();
    }
    expect((await runWith({ action: "continue", reason: "too long", confidence: null, backoffMinutes: null, proposedActionSummary: "x".repeat(241) })).action).toBe("escalate");
  });
});

describe("P0-55b Step 2: Gate C shadow call-site on failure-cascade deferral", () => {
  it("marks non-v1 actions ineligible and runs 0 provider calls when mode is off", async () => {
    const w = await seedDeferredRun();
    stubGateCEnv(w.missionId);
    const fetchMock = vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "retry" }));
    vi.stubGlobal("fetch", fetchMock);

    const evidence = await buildGateCEvidenceForStep(db, {
      run: w.run, stepRun: w.failedStep,
      stepDef: { id: "collect", name: "Collect", type: "tool", toolName: "http_fetch" }, now: w.now,
    });
    const byAction = new Map(evidence.availableActions.map((a) => [a.action, a]));
    for (const enabled of ["continue", "rerun_step", "escalate"] as const) expect(byAction.get(enabled)?.eligible).toBe(true);
    for (const disabled of ["wait", "reopen_issue", "adopt_artifacts", "close"] as const) expect(byAction.get(disabled)?.eligible).toBe(false);

    const res = await settleDeadlockFailureCascade(db, {
      run: w.run, stepsToSkip: [w.pendingStep], runSteps: w.steps, boundaryEnabled: true, now: w.now, mayFinalize: true,
    });
    expect(res?.action).toBe("deferred");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("observes Gate C shadow with promoted agreement, deduplicates across ticks, leaves DB state intact, and clamps on->shadow", async () => {
    const w = await seedDeferredRun();
    stubGateCEnv(w.missionId, "on");

    const evidence = await buildGateCEvidenceForStep(db, {
      run: w.run, stepRun: w.failedStep,
      stepDef: { id: "collect", name: "Collect", type: "tool", toolName: "http_fetch" }, now: w.now,
    });
    const sig = extractDecisionGateSignatureFromEnvelope({ gate: "C", evidence, stepKind: "tool", workflowMode: "static_dag" });
    expect(sig.promotable).toBe(true);
    if (!sig.promotable) return;

    for (let i = 0; i < 5; i += 1) {
      const attempt = {
        companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
        stepRunId: w.failedStepId, executionGeneration: 0, iterationIndex: i, retryCount: 0,
      };
      const v = await insertDecisionGateVerdict(db, {
        gate: "C", signatureKey: sig.signatureKey, evidenceHash: evidence.evidenceHash,
        attempt, action: "rerun_step", decisionSource: "tier2", providerId: "seed-tier2", sharpMode: "shadow",
      });
      await insertDecisionGateOutcome(db, {
        companyId: w.companyId, verdictEventId: v.id, outcomeClass: "success",
        verification: {
          kind: "exact_attempt_terminal_state", observedStatus: "completed",
          observedExecutionGeneration: 0, observedIterationIndex: i, observedRetryCount: 0,
        },
      });
    }

    const fetchMock = vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "transient source 404" }));
    vi.stubGlobal("fetch", fetchMock);

    const res1 = await settleDeadlockFailureCascade(db, {
      run: w.run, stepsToSkip: [w.pendingStep], runSteps: w.steps, boundaryEnabled: true, now: w.now, mayFinalize: true,
    });
    expect(res1?.action).toBe("deferred");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const res2 = await settleStuckFailureCascade(db, {
      run: w.run, pendingSteps: [w.pendingStep], boundaryStepRuns: w.steps, boundaryEnabled: true,
    });
    expect(res2.action).toBe("deferred");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const res3 = await observeGateCShadowForRun(db, {
      companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId, trigger: "deadlock",
    });
    expect(res3.observed).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const verdictRows = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, w.companyId),
      eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
      eq(workflowTransitionEvents.eventType, DECISION_GATE_VERDICT_EVENT_TYPE),
      eq(workflowTransitionEvents.executionGeneration, 1),
    ));
    expect(verdictRows).toHaveLength(1);
    const parsed = decisionGateVerdictPayloadSchema.parse(verdictRows[0]!.payload);
    expect(parsed.decisionSource).toBe("tier2");
    expect(parsed.sharpMode).toBe("shadow");
    expect(parsed.shadowSharpCandidate).toMatchObject({ action: "rerun_step", samples: 5, agreement: true });

    const [runAfter] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, w.workflowRunId));
    const [stepAfter] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.failedStepId));
    expect([runAfter?.status, stepAfter?.status, stepAfter?.retryCount]).toEqual(["running", "failed", 0]);
  });

  it("skips Tier-2 fetch across repeated reconciler ticks when Gate C signature is non-promotable (unclassified_failure)", async () => {
    const w = await seedDeferredRun({});
    stubGateCEnv(w.missionId, "shadow");
    const fetchMock = vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "unused", confidence: null, backoffMinutes: null, proposedActionSummary: null }));
    vi.stubGlobal("fetch", fetchMock);
    const r1 = await observeGateCShadowForRun(db, { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId, trigger: "deadlock" });
    const r2 = await observeGateCShadowForRun(db, { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId, trigger: "stuck" });
    expect([r1.observed, r2.observed]).toEqual([0, 0]);
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });
});
