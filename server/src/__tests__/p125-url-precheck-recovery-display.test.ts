import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, missions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import { executeRemoteWorkflowTool } from "../services/workflow/remote-tool-executor.js";
import { executeHttpWorkflowTool } from "../services/workflow/http-tool-adapter.js";
import { prepareToolCompletion, type ToolCompletionPreparationHooks } from "../services/workflow/tool-completion-preparation.js";
import { classifyToolStepFailure, decideToolStepRetryEligibility } from "../services/missions/tool-step-failure.js";
import { toolRecoverySafeText } from "../services/missions/tool-recovery-safe-display.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { setupWorkflow } from "./helpers/workflow-step-retry-fixtures.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;

const step: WorkflowStep = { id: "collect-service-source", type: "tool", toolNames: ["collect-service-source"] };
const prepHooks: ToolCompletionPreparationHooks = {
  normalizeRecord: (v) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}),
  getMetadataRecord: (v, key) => {
    const rec = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>)[key] : null;
    return rec && typeof rec === "object" && !Array.isArray(rec) ? rec as Record<string, unknown> : {};
  },
  readMetadataString: (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined),
  buildWorkflowStepRunMetadata: (_s, existing) =>
    (existing && typeof existing === "object" && !Array.isArray(existing) ? existing as Record<string, unknown> : {}),
};

function makeStepRow(companyId: string, runId: string, stepRunId: string) {
  return {
    run: { id: runId, companyId, missionId: randomUUID(), workflowId: randomUUID(), status: "running" } as typeof workflowRuns.$inferSelect,
    stepRun: {
      id: stepRunId, workflowRunId: runId, stepId: step.id, status: "running",
      retryCount: 0, executionGeneration: 0, lastDispatchRequestId: "req-p125",
      lastDispatchErrorSummary: null, metadata: {},
    } as typeof workflowStepRuns.$inferSelect,
  };
}

describeEP("P1-25 Gate B precheck -> prepareToolCompletion -> input_contract classification", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("p125-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("hoists strict permanent input_contract failure from Gate B 404 precheck and classifies owner action", async () => {
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    const missionId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: `P125-${companyId.slice(0, 8)}`,
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`,
    });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "P125 mission", status: "active" });
    const { runId } = await setupWorkflow(db, companyId, [step as unknown as Record<string, unknown>]);
    await db.update(workflowRuns).set({ missionId }).where(eq(workflowRuns.id, runId));
    const requestId = `req-${randomUUID()}`;
    const [stepRun] = await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId: step.id, status: "running", lastDispatchRequestId: requestId,
    }).returning();
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));

    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", missionId);
    const fetchImpl = vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    const executeHttp = vi.fn() as unknown as typeof executeHttpWorkflowTool;

    const remoteResult = await executeRemoteWorkflowTool({
      db, companyId, toolId: randomUUID(), toolName: "collect-service-source",
      parameters: { url: "https://93.184.216.34/integrations" }, requestId,
      workflowRunId: runId, stepId: step.id, adapterType: "http",
      adapterConfig: { url: "https://collector.example/fetch", method: "POST" },
      remoteDeps: { fetchImpl, executeHttp },
    });

    expect(remoteResult?.status).toBe(422);
    expect((remoteResult?.body.data as Record<string, unknown>).failure).toEqual({
      schemaVersion: 1, code: "input_contract", retryability: "permanent",
    });

    const prepared = await prepareToolCompletion({ run: run!, stepRun: stepRun! }, step, {
      companyId, stepRunId: stepRun!.id, requestId, success: false,
      data: remoteResult?.body.data, error: remoteResult?.body.error,
    }, prepHooks);

    const toolResult = prepared.resultMetadata.toolResult as Record<string, unknown>;
    expect(toolResult.failure).toEqual({ schemaVersion: 1, code: "input_contract", retryability: "permanent" });

    const classifiedRow = { ...stepRun!, status: "failed", metadata: prepared.resultMetadata } as typeof workflowStepRuns.$inferSelect;
    const classification = classifyToolStepFailure(step, classifiedRow);
    const decision = decideToolStepRetryEligibility(step, classifiedRow);

    expect(classification.className).toBe("input_contract");
    expect(classification.retryPolicy).toBe("fix_input_contract_before_retry");
    expect(classification.typedEvidence).toBe(true);
    expect(classification.autoRetryEligible).toBe(false);
    expect(classification.requiredAction).toContain("owner-recovery/replacement");
    expect(classification.requiredAction).toContain("request_input");
    expect(classification.requiredAction).not.toContain("tool_bug_or_unknown");
    expect(decision.automaticRetry).toBe(false);
    expect(decision.retryCeiling).toBe(0);
  });
});

describe("P1-25 prepareToolCompletion spoofing rejection", () => {
  const validPause = { schemaVersion: "workflow.checkpoint-pause.v1", reasonCode: "collect_url_precheck_failed" };

  it.each([
    ["transient with precheck pause", {
      reasonCode: "collect_url_precheck_failed", checkpointPause: validPause,
      failure: { schemaVersion: 1, code: "network_transient", retryability: "transient" },
    }],
    ["transient without precheck pause", {
      failure: { schemaVersion: 1, code: "network_transient", retryability: "transient" },
    }],
    ["permanent missing checkpointPause", {
      reasonCode: "collect_url_precheck_failed",
      failure: { schemaVersion: 1, code: "input_contract", retryability: "permanent" },
    }],
    ["permanent mismatched checkpointPause.reasonCode", {
      reasonCode: "collect_url_precheck_failed",
      checkpointPause: { schemaVersion: "workflow.checkpoint-pause.v1", reasonCode: "other_reason" },
      failure: { schemaVersion: 1, code: "input_contract", retryability: "permanent" },
    }],
    ["permanent extra 4th key rejected by strict schema", {
      reasonCode: "collect_url_precheck_failed", checkpointPause: validPause,
      failure: { schemaVersion: 1, code: "input_contract", retryability: "permanent", extra: true },
    }],
    ["permanent non-input_contract code (auth_missing) rejected by hoisting guard", {
      reasonCode: "collect_url_precheck_failed", checkpointPause: validPause,
      failure: { schemaVersion: 1, code: "auth_missing", retryability: "permanent" },
    }],
  ])("never hoists %s into toolResult.failure", async (_label, data) => {
    const row = makeStepRow(randomUUID(), randomUUID(), randomUUID());
    const prepared = await prepareToolCompletion(row, step, {
      companyId: row.run.companyId, stepRunId: row.stepRun.id, success: false, data, error: "failed",
    }, prepHooks);
    const toolResult = prepared.resultMetadata.toolResult as Record<string, unknown>;
    expect(toolResult.failure).toBeUndefined();

    const failedRow = { ...row.stepRun, status: "failed", metadata: prepared.resultMetadata } as typeof workflowStepRuns.$inferSelect;
    const decision = decideToolStepRetryEligibility(step, failedRow);
    expect(decision.classification.className).toBe("tool_bug_or_unknown");
    expect(decision.automaticRetry).toBe(false);
  });

  it("keeps explicit input.failure untouched so malformed-object rejection stays intact", async () => {
    const row = makeStepRow(randomUUID(), randomUUID(), randomUUID());
    const malformed = { schemaVersion: 1, code: "timeout", retryability: "permanent" };
    const prepared = await prepareToolCompletion(row, step, {
      companyId: row.run.companyId, stepRunId: row.stepRun.id, success: false,
      failure: malformed,
      data: {
        reasonCode: "collect_url_precheck_failed", checkpointPause: validPause,
        failure: { schemaVersion: 1, code: "input_contract", retryability: "permanent" },
      },
    }, prepHooks);
    const toolResult = prepared.resultMetadata.toolResult as Record<string, unknown>;
    expect(toolResult.failure).toEqual(malformed);
  });
});

describe("P1-25 toolRecoverySafeText URL display and fail-closed redaction", () => {
  it("preserves public http(s) URL inside JSON while stripping query/hash and keeping trailing JSON", () => {
    const raw = '{"url":"https://github.com/spec-kit/integrations?tab=readme#top","slug":"integrations"}';
    expect(toolRecoverySafeText(raw)).toBe('{"url":"https://github.com/spec-kit/integrations","slug":"integrations"}');
  });

  it("preserves public URL while still redacting sibling JSON secret keys", () => {
    const raw = '{"url":"https://github.com/spec-kit/integrations","api_token":"TOP_SECRET_123"}';
    const safe = toolRecoverySafeText(raw);
    expect(safe).toContain("https://github.com/spec-kit/integrations");
    expect(safe).not.toContain("TOP_SECRET_123");
    expect(safe).toContain('"api_token":"[REDACTED]"');
  });

  it("preserves multiple public URLs in a single JSON string", () => {
    const raw = '{"a":"https://github.com/spec-kit/integrations?x=1","b":"https://example.test/docs#top"}';
    expect(toolRecoverySafeText(raw)).toBe('{"a":"https://github.com/spec-kit/integrations","b":"https://example.test/docs"}');
  });

  it.each([
    ["userinfo", "https://user:PASS_SENTINEL@example.test/path"],
    ["default port 443 spoof", "https://user:443\nPASS_SENTINEL@example.test/path"],
    ["default port 80 spoof", "http://user:80\nPASS_SENTINEL@example.test/path"],
    ["quote inside userinfo", 'https://user:1234"PASS_SENTINEL@example.test/path'],
    ["bare dotted authority with newline before @", "https://user.name\nPASS_SENTINEL@example.test/path"],
    ["backslash escape inside JSON", '{"url":"https://example.test/a\\"PASS_SENTINEL@evil.test"}'],
    ["non-http scheme", "postgres://user:PASS_SENTINEL@db.example/app"],
  ])("fails closed for %s without leaking sentinel", (_label, input) => {
    const safe = toolRecoverySafeText(input);
    expect(safe).toContain("[REDACTED_URL]");
    expect(safe).not.toContain("PASS_SENTINEL");
  });

  it.each([
    ["comma in query", "https://example.test/api?scopes=read,write&sig=SECRET", "https://example.test/api"],
    ["parens in path", "https://en.wikipedia.org/wiki/Foo_(bar)?sig=SECRET", "https://en.wikipedia.org/wiki/Foo_(bar)"],
    ["semicolon in query", "https://example.test/api?a=1;sig=SECRET", "https://example.test/api"],
    ["brackets in query", "https://example.test/api?arr[0]=1&sig=SECRET", "https://example.test/api"],
    ["braces in query", "https://example.test/api?tpl={x}&sig=SECRET", "https://example.test/api"],
    ["comma in fragment", "https://example.test/api#a,SECRET", "https://example.test/api"],
    ["wrapping parens around query", "(https://example.test/api?a=1&sig=SECRET)", "(https://example.test/api"],
    ["trailing prose after plain-text URL fails closed", "(https://example.test/path), next", "([REDACTED_URL]"],
  ])("Bypass 1: strips query/hash cleanly for %s without leaking SECRET", (_label, input, expected) => {
    const safe = toolRecoverySafeText(input);
    expect(safe).toBe(expected);
    expect(safe).not.toContain("SECRET");
  });

  it.each([
    ["Bypass 1 matrix param in path", "https://example.test/api;jsessionid=SECRET"],
    ["Bypass 2 double-quoted space tail", 'err: "https://user.name" SECRET@example.test/path"'],
    ["Bypass 2 single-quoted space tail", "err: 'https://user.name' SECRET@example.test/path'"],
    ["Bypass 2 double-quoted comma unquoted tail", 'err: "https://user.name",SECRET@example.test"'],
    ["Bypass 2 double-quoted brace tail", 'err: "https://user.name"} SECRET@example.test/path"'],
    ["Bypass 3 slash inside query before newline @", "https://user.name?a=/\nSECRET@example.test"],
    ["Bypass 3 nested scheme before newline @", "https://user.name\nhttps://a.b/c\nSECRET@example.test"],
    ["Round 2 DQ brace-close", 'err: "https://example.test/api?q="}} SECRET"'],
    ["Round 2 DQ brace-comma", 'err: "https://example.test/api?q="}, SECRET"'],
    ["Round 2 DQ comma-num", 'err: "https://example.test/api?q=",1 SECRET"'],
    ["Round 2 DQ comma-array", 'err: "https://example.test/api?q=",[SECRET]"'],
    ["Round 2 DQ bare-authority @", 'err: "https://user.name/p"}} SECRET@evil.test"'],
    ["Round 2 SQ space", "err: 'https://example.test/api?q=' SECRET'"],
    ["Round 2 SQ comma", "err: 'https://example.test/api?q=',SECRET'"],
    ["Round 2 SQ brace", "err: 'https://example.test/api?q='}SECRET'"],
    ["Round 2 SQ nested DSN", "err: 'https://example.test/r?u=postgres://u:p' SECRET'"],
  ])("Gate 3 vector fails closed without leaking SECRET: %s", (_label, input) => {
    const safe = toolRecoverySafeText(input);
    expect(safe).toContain("[REDACTED_URL]");
    expect(safe).not.toContain("SECRET");
  });

  it("preserves valid JSON URLs, labeled evidence JSON, email contact fields, and arrays", () => {
    const obj = '{"url":"https://github.com/spec-kit/integrations","contact":"ops@example.test"}';
    expect(toolRecoverySafeText(obj)).toBe(obj);
    expect(toolRecoverySafeText('{"url":"https://example.test"}')).toBe('{"url":"https://example.test/"}');
    expect(toolRecoverySafeText('["https://example.test","https://other.test"]')).toBe('["https://example.test/","https://other.test/"]');
    const argsLine = toolRecoverySafeText('toolInvocationArgs: {"url":"https://github.com/spec-kit/integrations?tab=1#top","api_token":"TOP_SECRET"}');
    expect(argsLine).toContain("https://github.com/spec-kit/integrations");
    expect(argsLine).not.toContain("TOP_SECRET");
    const stdoutLine = toolRecoverySafeText('stdout: {"reasonCode":"collect_url_precheck_failed","checkpointPause":{"targetUrl":"https://github.com/spec-kit/integrations"}}');
    expect(stdoutLine).toContain("https://github.com/spec-kit/integrations");
  });

  it("handles 50K trailing parens in O(N) (< 100ms)", () => {
    const start = performance.now();
    const safe = toolRecoverySafeText("https://example.test/a" + ")".repeat(50_000));
    expect(performance.now() - start).toBeLessThan(100);
    expect(safe.startsWith("https://example.test/a)")).toBe(true);
  });

  it.each([
    ["ghp PAT label", 'ghp_1234567890abcdef: {"message":"Bad credentials"}', "ghp_1234567890abcdef"],
    ["AWS key label", 'AKIAIOSFODNN7EXAMPLE: {"url":"https://example.test/a"}', "AKIAIOSFODNN7EXAMPLE"],
    ["OpenAI key label", 'sk-proj-abc123XYZ789: {"error":"denied"}', "sk-proj-abc123XYZ789"],
    ["Slack token label", 'xoxb-123456-abcdef: {"ok":false}', "xoxb-123456-abcdef"],
    ["substring secret in label", 'user_sk-live-987654: {"ok":false}', "sk-live-987654"],
    ["secret spanning label and json", 'err: {"k":"v"}', 'err: {"k"'],
  ])("redacts explicit secrets in SAFE_JSON_LABEL_RE prefix: %s", (_name, input, secret) => {
    const safe = toolRecoverySafeText(input, [secret]);
    expect(safe).not.toContain(secret);
    expect(safe).toContain("[REDACTED]");
  });

  it.each([
    ["compact JSON w/ sibling", '{"api_key":"K1","owner":"SECRET_29"}', '{"api_key":"K1","owner":"SECRET_29"}', "SECRET_29"],
    ["pretty GCP SA JSON", '{\n  "client_id": "12345",\n  "project": "SECRET_PROJ"\n}', '{\n  "client_id": "12345",\n  "project": "SECRET_PROJ"\n}', "SECRET_PROJ"],
    ["PEM/JSON hybrid", '{"cert":"-----BEGIN PRIVATE KEY-----\\nSECRET_30\\n-----END PRIVATE KEY-----"}', '{"cert":"-----BEGIN PRIVATE KEY-----\\nSECRET_30\\n-----END PRIVATE KEY-----"}', "SECRET_30"],
    ["multi-space label+JSON", 'err:  ["SECRET_ARR"]', 'err:  ["SECRET_ARR', "SECRET_ARR"],
  ])("pre-redacts explicit JSON-shaped secrets before JSON.parse: %s", (_name, input, secret, sentinel) => {
    const safe = toolRecoverySafeText(input, [secret]);
    expect(safe).not.toContain(sentinel);
    expect(safe).toContain("[REDACTED]");
  });
});
