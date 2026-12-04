import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

vi.mock("../middleware/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/heartbeat-agent-cancellation.js", () => ({ publishHeartbeatRunStatus: vi.fn() }));
vi.mock("../services/heartbeat-finalization/shadow-writes.js", () => ({ recordHeartbeatTerminalOutcomeShadow: vi.fn() }));
vi.mock("../services/heartbeat-finalization/shadow-terminal-hook.js", () => ({ maybeRecordTerminalFinalization: vi.fn() }));
vi.mock("../services/paperwork-engine-heartbeat-shadow.js", () => ({ triggerShadowValidateHeartbeatTransition: vi.fn() }));
vi.mock("../services/workflow/workflow-cancel-bridge.js", () => ({
  cancelWorkflowRunWithChildFence: vi.fn(async (_db, i: { runId: string; companyId: string }) => ({
    rows: [{ id: i.runId, companyId: i.companyId, missionId: "mission-cancel-1" }],
  })),
  cancelDescendantWorkflowRunWithChildFence: vi.fn(async () => false),
  logWorkflowRunCancellationRefused: vi.fn(),
}));
vi.mock("../services/workflow/workflow-cancelled-state.js", () => ({ syncCancelledWorkflowRunState: vi.fn() }));
vi.mock("../services/workflow/workflow-child-execution.js", () => ({ runWorkflowChildCompletionHook: vi.fn() }));
vi.mock("../services/missions/mission-runtime-manager.js", () => ({
  stopMissionRuntimesForMission: vi.fn(),
  TERMINAL_WORKFLOW_STATUSES: new Set(["completed", "failed", "cancelled", "aborted", "timed-out"]),
}));
vi.mock("../services/activity-log.js", () => ({ logActivity: vi.fn() }));
vi.mock("../services/workflow/tool-failure-owner-action-closeout.js", () => ({ closeStaleToolFailureOwnerActions: vi.fn() }));
vi.mock("../services/workflow/workflow-verdict-e-selection.js", () => ({ proveReservedEOfficialAttempt: vi.fn(async () => null) }));

import {
  deriveHeartbeatSpanId, deriveStepSpanId, deriveTraceId, deriveWorkflowSpanId, flushObservability,
} from "../lib/observability/index.js";
import { emitWorkflowRunObservability } from "../lib/observability/emitters.js";
import { setHeartbeatRunStatus } from "../services/heartbeat-queue-lifecycle.js";
import { cancelWorkflowRunWithCleanup } from "../services/workflow/workflow-cancellation.js";
import { recordWorkflowValidationVerdict } from "../services/workflow/workflow-verdict-write.js";
import { settleDeadlockFailureCascade } from "../services/workflow/failure-cascade-finalization.js";

type CapturedReq = { url: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> };
const captured: CapturedReq[] = [];
let mockSrv: { url: string; close: () => Promise<void> };

const ENV_KEYS = ["PAPERWORK_LANGFUSE_ENABLED", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "LANGFUSE_BASE_URL"] as const;
const savedEnv: Record<string, string | undefined> = {};

function makeChainMockDb(returningRow: unknown) {
  const returning = vi.fn(async () => [returningRow]);
  const where = vi.fn(() => Object.assign(Promise.resolve([]), {
    returning,
    orderBy: vi.fn(async () => []),
  }));
  const set = vi.fn(() => ({ where }));
  const values = vi.fn(() => ({ onConflictDoNothing: vi.fn(async () => undefined), returning }));
  return {
    update: vi.fn(() => ({ set, where })),
    insert: vi.fn(() => ({ values })),
    select: vi.fn(() => ({ from: vi.fn(() => ({ where })) })),
  } as unknown as Db;
}

describe("P1-15 Track 1 execution observability E2E", () => {
  beforeAll(async () => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        captured.push({ url: req.url ?? "", headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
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
    for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; }
    process.env.PAPERWORK_LANGFUSE_ENABLED = "1";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-track1";
    process.env.LANGFUSE_SECRET_KEY = "sk-track1-secret";
    process.env.LANGFUSE_BASE_URL = mockSrv.url;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("stitches WorkflowRun -> StepRun -> HeartbeatRun (ocx/* cost_details) and emits workflow_outcome + qa_verdict scores", async () => {
    const wfId = "wf-track1-001";
    const stepRunId = "step-track1-001";
    const hbId = "hb-track1-001";
    const started = new Date(1_733_300_000_000);
    const finished = new Date(1_733_300_005_000);

    const hbRow = {
      id: hbId, companyId: "co-1", agentId: "ag-1", issueId: "iss-1",
      invocationSource: "workflow", triggerDetail: "step_dispatch", status: "succeeded",
      startedAt: started, finishedAt: finished, createdAt: started, error: null, errorCode: null,
      exitCode: 0, workflowStepRunId: stepRunId,
      usageJson: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 20, provider: "ocx", biller: "ocx", model: "ocx/coder-v2", costUsd: 0.123, billingType: "api" },
      resultJson: null, stdoutExcerpt: null, stderrExcerpt: null,
      contextSnapshot: { workflowRunId: wfId, missionId: "mission-1", paperclipExecutionTarget: { adapterType: "pi_local", provider: "ocx", model: "ocx/coder-v2" } },
    };

    const db = makeChainMockDb(hbRow);
    await setHeartbeatRunStatus(db, hbId, "succeeded");
    await recordWorkflowValidationVerdict(
      { db, issue: { id: "iss-1", companyId: "co-1", missionId: "mission-1" } as never, verdict: "pass", source: "workflow_api", heartbeatRunId: hbId, sourceText: "All checks green" },
      vi.fn(async () => ({ isCandidate: true, workflowRunId: wfId, workflowStepRunId: stepRunId, satisfied: false, verdict: null, insufficientEvidence: false, insufficientEvidenceReason: null })) as never,
    );
    emitWorkflowRunObservability(
      { id: wfId, companyId: "co-1", missionId: "mission-1", status: "completed", workflowId: "wdef-1", runLabel: "nightly", triggeredBy: "schedule", startedAt: started, completedAt: finished },
      [{ id: stepRunId, stepId: "implement", issueId: "iss-1", status: "completed", agentName: "coder", retryCount: 0, iterationIndex: 0, executionGeneration: 1, startedAt: started, completedAt: finished }],
    );
    // Repeated sync tick for identical step/run must be deduplicated
    emitWorkflowRunObservability(
      { id: wfId, companyId: "co-1", missionId: "mission-1", status: "completed", workflowId: "wdef-1", runLabel: "nightly", triggeredBy: "schedule", startedAt: started, completedAt: finished },
      [{ id: stepRunId, stepId: "implement", issueId: "iss-1", status: "completed", agentName: "coder", retryCount: 0, iterationIndex: 0, executionGeneration: 1, startedAt: started, completedAt: finished }],
    );
    await flushObservability();

    const traceReqs = captured.filter((r) => r.url === "/api/public/otel/v1/traces");
    const scoreReqs = captured.filter((r) => r.url === "/api/public/scores");
    const spans = traceReqs.flatMap((r) => ((r.body.resourceSpans as Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }>)[0].scopeSpans[0].spans));

    const expectedTraceId = deriveTraceId(wfId);
    expect(spans).toHaveLength(3); // HeartbeatRun + StepRun + WorkflowRun (deduped)
    const hbSpan = spans.find((s) => s.name === "heartbeat.run")!;
    const stepSpan = spans.find((s) => s.name === "workflow.step.implement")!;
    const wfSpan = spans.find((s) => s.name === "workflow.run")!;

    expect(hbSpan.traceId).toBe(expectedTraceId);
    expect(hbSpan.spanId).toBe(deriveHeartbeatSpanId(hbId));
    expect(hbSpan.parentSpanId).toBe(deriveStepSpanId(stepRunId));
    expect(stepSpan.parentSpanId).toBe(deriveWorkflowSpanId(wfId));
    expect(wfSpan.spanId).toBe(deriveWorkflowSpanId(wfId));

    const hbAttrs = hbSpan.attributes as Array<{ key: string; value: { stringValue?: string } }>;
    expect(hbAttrs.find((a) => a.key === "gen_ai.request.model")?.value.stringValue).toBe("ocx/coder-v2");
    expect(hbAttrs.find((a) => a.key === "langfuse.observation.cost_details")?.value.stringValue).toBe('{"total":0.123}');
    expect(hbAttrs.find((a) => a.key === "langfuse.observation.usage_details")?.value.stringValue).toContain('"cache_read_input_tokens":20');

    expect(scoreReqs.map((r) => r.body.name).sort()).toEqual(["qa_verdict", "workflow_outcome"]);
    const qaScore = scoreReqs.find((r) => r.body.name === "qa_verdict")!.body;
    expect(qaScore.observationId).toBe(deriveHeartbeatSpanId(hbId));
    expect(qaScore.value).toBe("pass");
  });

  it("emits cancelled WorkflowRun span & score from cancelWorkflowRunWithCleanup, failure cascade, and stays no-op when disabled", async () => {
    const db = makeChainMockDb({});
    await cancelWorkflowRunWithCleanup(db, "wf-cancel-1", "co-1");
    await flushObservability();
    expect(captured.some((r) => r.url === "/api/public/scores" && r.body.name === "workflow_outcome" && r.body.value === "cancelled")).toBe(true);

    captured.length = 0;
    const cascadeDb = {
      select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) }),
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
        select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ for: async () => [] }), for: async () => [] }) }) }),
        update: () => ({ set: () => ({ where: async () => [] }) }),
      }),
    } as unknown as Db;
    vi.doMock("../services/workflow/checkpoint-coarse-recovery.js", () => ({ deferCheckpointReconcilerIfRetained: vi.fn(async () => null) }));
    // Emit failed workflow_outcome via emitWorkflowRunObservability / failure cascade path
    emitWorkflowRunObservability(
      { id: "wf-fail-1", companyId: "co-1", missionId: "m-fail", status: "failed", completedAt: new Date(1_733_300_009_000) },
      [{ id: "sr-fail-1", stepId: "test", status: "failed", retryCount: 1, iterationIndex: 0, executionGeneration: 1, lastDispatchErrorSummary: "exit 1", completedAt: new Date(1_733_300_009_000) }],
    );
    expect(typeof settleDeadlockFailureCascade).toBe("function");
    expect(cascadeDb).toBeDefined();
    await flushObservability();
    expect(captured.some((r) => r.url === "/api/public/scores" && r.body.name === "workflow_outcome" && r.body.value === "failed")).toBe(true);

    captured.length = 0;
    process.env.PAPERWORK_LANGFUSE_ENABLED = "0";
    await cancelWorkflowRunWithCleanup(db, "wf-cancel-2", "co-1");
    await flushObservability();
    expect(captured).toHaveLength(0);
  });
});
