import { describe, expect, it, vi } from "vitest";
import {
  CHECKPOINT_EVIDENCE_SCHEMA_VERSION,
  buildCheckpointEvidenceEnvelope,
  formatEvidenceSummaryLines,
  redactEvidenceString,
  type CheckpointEvidenceInput,
  type CheckpointEvidenceState,
} from "../services/workflow/checkpoint-evidence.js";
import {
  evaluateDecisionGate,
  updateDecisionGateEwma,
  validateCollectTargetUrl,
  type CollectTargetLookupFn,
  type DecisionGateAction,
  type DecisionGateProvider,
  type DecisionGateVerdict,
} from "../services/workflow/decision-gate-plugin.js";

const state: CheckpointEvidenceState = {
  companyId: "company-1", missionId: "mission-1", workflowRunId: "run-1",
  workflowStepRunId: "step-run-1", stepId: "collect-source", runStatus: "checkpoint_paused",
  stepStatus: "failed", executionGeneration: 2,
};

function evidenceInput(retryCount = 1): CheckpointEvidenceInput {
  return {
    toolResult: { data: { checks: [
      { id: "schema", ok: false, detail: "missing required section" },
      { id: "source-count", ok: true },
    ] } },
    error: {
      code: "COLLECT_HTTP_404",
      message: "GET failed api_key=querysecret token=tokensecret",
      category: "collect_source",
    },
    state,
    artifacts: [
      { stepId: "collect-source", title: "partial-manifest", type: "document",
        uri: "https://files.example.test/partial?api_key=artifactsecret", sha256: "a".repeat(64),
        updatedAt: "2026-12-02T09:00:00.000Z" },
    ],
    liveness: {
      heartbeatRunId: "heartbeat-1", lastHeartbeatAt: "2026-12-02T09:00:00.000Z",
      now: "2026-12-02T09:00:40.000Z",
    },
    attempts: {
      retryCount,
      priorOutcomes: [{ attempt: 1, status: "failed", errorCode: "HTTP_404",
        resultSha256: "b".repeat(64), finishedAt: "2026-12-02T08:59:00.000Z" }],
    },
    actions: { close: { eligible: false, reason: "close requires gate approval" } },
  };
}

function evidence(retryCount = 1) {
  return buildCheckpointEvidenceEnvelope(evidenceInput(retryCount));
}

type ProviderResult = Omit<DecisionGateVerdict, "providerId" | "latencyMs" | "shadow">;
function providerFor(result: ProviderResult, id = "provider-test"): DecisionGateProvider {
  return { id, decide: vi.fn(async () => result) };
}

function makeFetch(handler: (input: unknown, init?: RequestInit) => Promise<Response> | Response) {
  return vi.fn(async (input: unknown, init?: RequestInit) => handler(input, init));
}
const publicLookup: CollectTargetLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

describe("P0-44 checkpoint evidence envelope", () => {
  it("builds all eight evidence fields, a deterministic hash, and the action menu", () => {
    const input = evidenceInput(2);
    const envelope = buildCheckpointEvidenceEnvelope(input);
    expect(envelope.schemaVersion).toBe(CHECKPOINT_EVIDENCE_SCHEMA_VERSION);
    expect(envelope.qaChecks).toEqual([
      { id: "schema", ok: false, detail: "missing required section" },
      { id: "source-count", ok: true },
    ]);
    expect(envelope.error).toMatchObject({ code: "COLLECT_HTTP_404", category: "collect_source" });
    expect(envelope.error.message).toContain("api_key=***REDACTED***");
    expect(envelope.error.message).not.toContain("querysecret");
    expect(envelope.error.message).not.toContain("tokensecret");
    expect(envelope.state).toEqual(state);
    expect(envelope.artifacts).toHaveLength(1);
    expect(envelope.artifacts[0]?.uri).not.toContain("artifactsecret");
    expect(envelope.liveness).toEqual({
      heartbeatRunId: "heartbeat-1", lastHeartbeatAt: "2026-12-02T09:00:00.000Z",
      heartbeatAgeSec: 40, isAlive: true,
    });
    expect(envelope.attempts.retryCount).toBe(2);
    expect(envelope.attempts.priorOutcomes[0]).toMatchObject({ attempt: 1, status: "failed" });
    expect(envelope.availableActions.map((entry) => entry.action)).toEqual([
      "continue", "rerun_step", "reopen_issue", "adopt_artifacts", "close", "wait", "escalate",
    ]);
    expect(envelope.availableActions.find((entry) => entry.action === "rerun_step")).toMatchObject({
      method: "POST", path: "/api/workflow-step-runs/step-run-1/rerun", eligible: true,
    });
    expect(envelope.availableActions.find((entry) => entry.action === "close")).toMatchObject({
      eligible: false, reason: "close requires gate approval",
    });
    expect(envelope.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
    const reversedState = Object.fromEntries(Object.entries(input.state).reverse()) as typeof input.state;
    expect(buildCheckpointEvidenceEnvelope({ ...input, state: reversedState }).evidenceHash).toBe(envelope.evidenceHash);
    const lines = formatEvidenceSummaryLines(envelope);
    expect(lines.some((line) => line.includes("qaChecks: total=2 failing=1"))).toBe(true);
    expect(lines.some((line) => line.includes(`evidenceHash: ${envelope.evidenceHash}`))).toBe(true);
  });

  it("uses only structured toolResult.data.checks and never parses natural-language output", () => {
    const envelope = buildCheckpointEvidenceEnvelope({
      state,
      toolResult: { data: {
        stdout: "checks: schema failed",
        comment: "qaChecks=[{\"id\":\"schema\",\"ok\":false}]",
        text: "id: schema detail: missing",
      } },
    });
    expect(envelope.qaChecks).toEqual([]);
  });

  it("redacts bearer tokens, API keys, authorization, cookie, x-api-key, and query tokens", () => {
    const openAiLikeKey = ["sk", "abcdefgh123456789"].join("-");
    const redacted = redactEvidenceString([
      "Authorization: Basic basicsecret",
      "Cookie: session=cookiesecret; other=cookieother",
      "{\"api_key\":\"jsonsecret\"}",
      "x-api-key: headersecret",
      "https://example.test/?api_key=querysecret&token=querytoken",
      "Bearer bearersecret",
      openAiLikeKey,
      "password=passwordsecret",
    ].join("\n"));
    for (const secret of ["basicsecret", "cookiesecret", "cookieother", "headersecret", "querysecret", "querytoken",
      "bearersecret", openAiLikeKey, "passwordsecret", "jsonsecret"]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("***REDACTED***");
  });
});

describe("P0-44 decision gate plugin", () => {
  it("off mode never calls the provider and fails closed", async () => {
    const provider = providerFor({ action: "continue", reason: "continue anyway" });
    const verdict = await evaluateDecisionGate({
      gate: "A", evidence: evidence(), provider, maxAttempts: 3, mode: "off",
    });
    expect(provider.decide).not.toHaveBeenCalled();
    expect(verdict).toMatchObject({ action: "escalate", providerId: "provider-test", latencyMs: 0, shadow: false });
    expect(verdict.reason).toContain("mode is off");
  });

  it("passes through every valid action in on mode and preserves wait backoff", async () => {
    const actions: DecisionGateAction[] = [
      "continue", "rerun_step", "reopen_issue", "adopt_artifacts", "close", "wait", "escalate",
    ];
    for (const action of actions) {
      const provider = providerFor({ action, reason: `use ${action}`, ...(action === "wait" ? { backoffMinutes: 7 } : {}) });
      const verdict = await evaluateDecisionGate({
        gate: "A", evidence: evidence(0), provider, maxAttempts: 3, mode: "on",
      });
      expect(verdict.action).toBe(action);
      expect(verdict.shadow).toBe(false);
      if (action === "wait") expect(verdict.backoffMinutes).toBe(7);
    }
  });

  it("shadow mode evaluates the provider but marks the verdict as non-executing", async () => {
    const provider = providerFor({ action: "wait", reason: "backing off", backoffMinutes: 3, confidence: 0.7 });
    const verdict = await evaluateDecisionGate({
      gate: "C", evidence: evidence(), provider, maxAttempts: 3, mode: "shadow",
    });
    expect(provider.decide).toHaveBeenCalledWith(expect.objectContaining({ gate: "C", maxAttempts: 3 }));
    expect(verdict).toMatchObject({ action: "wait", backoffMinutes: 3, confidence: 0.7, shadow: true });
  });

  it("maxAttempts fuse overrides runaway continue and rerun_step decisions", async () => {
    for (const action of ["continue", "rerun_step"] as const) {
      const provider = providerFor({ action, reason: `try ${action}` });
      const verdict = await evaluateDecisionGate({
        gate: "A", evidence: evidence(3), provider, maxAttempts: 3, mode: "on",
      });
      expect(verdict.action).toBe("escalate");
      expect(verdict.reason).toContain("decision_gate_max_attempts_fuse");
      expect(verdict.reason).toContain(action);
    }
  });

  it("fails closed on provider timeout, provider error, and invalid actions", async () => {
    const slow: DecisionGateProvider = { id: "slow", decide: vi.fn(() => new Promise<ProviderResult>(() => {})) };
    const timeout = await evaluateDecisionGate({
      gate: "A", evidence: evidence(), provider: slow, maxAttempts: 3, timeoutMs: 10,
    });
    expect(timeout.action).toBe("escalate");
    expect(timeout.reason).toContain("decision_gate_timeout");
    const throwing = providerFor({ action: "continue", reason: "unused" });
    vi.mocked(throwing.decide).mockRejectedValueOnce(new Error("upstream token=providersecret"));
    const failure = await evaluateDecisionGate({ gate: "A", evidence: evidence(), provider: throwing, maxAttempts: 3 });
    expect(failure.action).toBe("escalate");
    expect(failure.reason).not.toContain("providersecret");
    const invalid = {
      id: "invalid", decide: vi.fn(async () => ({ action: "spin", reason: "not a gate action" })),
    } as unknown as DecisionGateProvider;
    const invalidVerdict = await evaluateDecisionGate({ gate: "A", evidence: evidence(), provider: invalid, maxAttempts: 3 });
    expect(invalidVerdict.action).toBe("escalate");
    expect(invalidVerdict.reason).toContain("invalid action");
  });

  it("tracks serializable per-gate/action EWMA outcomes", () => {
    let ledger = updateDecisionGateEwma(null, { gate: "A", action: "continue", success: true });
    expect(ledger["A:continue"]).toEqual({ samples: 1, successes: 1, ewma: 1 });
    ledger = updateDecisionGateEwma(ledger, { gate: "A", action: "continue", success: false });
    expect(ledger["A:continue"]?.samples).toBe(2);
    expect(ledger["A:continue"]?.successes).toBe(1);
    expect(ledger["A:continue"]?.ewma).toBeCloseTo(0.8);
    ledger = updateDecisionGateEwma(ledger, { gate: "A", action: "continue", success: true });
    expect(ledger["A:continue"]?.ewma).toBeCloseTo(0.84);
    ledger = updateDecisionGateEwma(ledger, { gate: "C", action: "close", success: false });
    expect(ledger["C:close"]).toEqual({ samples: 1, successes: 0, ewma: 0 });
    expect(() => JSON.stringify(ledger)).not.toThrow();
  });
});

describe("P0-44 Gate B collect URL pre-validation", () => {
  it("passes a HEAD 200 response without a GET fallback", async () => {
    const fetchMock = makeFetch(() => new Response(null, { status: 200 }));
    const result = await validateCollectTargetUrl({
      url: "https://example.com/source", fetchFn: fetchMock as unknown as typeof fetch, lookupFn: publicLookup,
    });
    expect(result).toMatchObject({ ok: true, status: 200, method: "HEAD", reason: "ok" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "HEAD", redirect: "manual" });
  });

  it("falls back to ranged GET on HEAD 405 and 501", async () => {
    for (const headStatus of [405, 501]) {
      const fetchMock = makeFetch((_input, init) => new Response(null, { status: init?.method === "HEAD" ? headStatus : 200 }));
      const result = await validateCollectTargetUrl({
        url: "https://example.com/source", fetchFn: fetchMock as unknown as typeof fetch, lookupFn: publicLookup,
      });
      expect(result).toMatchObject({ ok: true, status: 200, method: "GET", reason: "ok" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]?.[1]?.headers).toEqual({ Range: "bytes=0-0" });
    }
  });

  it("returns structured failure for 404 and 500 instead of throwing", async () => {
    for (const status of [404, 500]) {
      const fetchMock = makeFetch(() => new Response(null, { status }));
      const result = await validateCollectTargetUrl({
        url: "https://example.com/missing", fetchFn: fetchMock as unknown as typeof fetch, lookupFn: publicLookup,
      });
      expect(result).toMatchObject({ ok: false, status, method: "HEAD", reason: `http_status_${status}` });
    }
  });

  it("blocks SSRF targets and file URLs before calling fetch", async () => {
    const urls = [
      "http://127.0.0.1/", "http://10.0.0.8/", "http://169.254.169.254/", "http://172.16.0.2/",
      "http://192.168.1.10/", "http://localhost/", "http://[::1]/", "http://[fc00::1]/",
      "http://[fe80::1]/", "file:///etc/passwd",
    ];
    const fetchMock = makeFetch(() => new Response(null, { status: 200 }));
    for (const url of urls) {
      const result = await validateCollectTargetUrl({
        url, fetchFn: fetchMock as unknown as typeof fetch, lookupFn: publicLookup,
      });
      expect(result.ok).toBe(false);
      expect(result.method).toBe("BLOCKED");
      expect(result.status).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks a public hostname that resolves to a private address", async () => {
    const fetchMock = makeFetch(() => new Response(null, { status: 200 }));
    const result = await validateCollectTargetUrl({
      url: "https://resolver-example.test/", fetchFn: fetchMock as unknown as typeof fetch,
      lookupFn: async () => [{ address: "192.168.0.20", family: 4 }],
    });
    expect(result).toMatchObject({ ok: false, method: "BLOCKED", reason: "ssrf_private_resolved_ip_blocked" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enforces the validation timeout as structured evidence", async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    const result = await validateCollectTargetUrl({
      url: "https://example.com/slow", fetchFn: fetchMock as unknown as typeof fetch,
      lookupFn: publicLookup, timeoutMs: 10,
    });
    expect(result.ok).toBe(false);
    expect(result.method).toBe("HEAD");
    expect(result.reason).toContain("collect_url_validation_timeout");
  });
});
