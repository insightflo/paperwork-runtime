// server/src/__tests__/harness-s1a-failure-streak.integration.test.ts
//
// HARNESS-S1a: structured retry failure signatures + server-authoritative
// consecutive failure streak. Real embedded PostgreSQL + Express supertest.
// Zero vi.mock — only real DB rows and real route handlers.

import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, workflowDefinitions, workflowRuns,
  workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { setupWorkflow } from "./helpers/workflow-step-retry-fixtures.js";
import { runHarnessRoutes } from "../routes/run-harness.js";
import { scheduleWorkflowStepRetry } from "../services/workflow/step-retry-scheduler.js";
import { appendRetryAttempt, computeConsecutiveSameFailureStreak, extractRetryFailureDetails } from "../services/workflow/retry-metadata.js";
import { buildWorkflowRunHarnessSummary } from "../services/workflow/harness-summary.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip harness-s1a integration tests: ${support.reason ?? "unsupported"}`);

const NOW = new Date("2026-12-14T00:00:00.000Z");
const THRESHOLDS = { stallMs: 5 * 60_000, maxMs: 60 * 60_000 };
const SIG_A = `retry.sig.v1:${"ab".repeat(12)}`;
const SIG_B = `retry.sig.v1:${"cd".repeat(12)}`;
const SIG_RE = /^retry\.sig\.v1:[0-9a-f]{24}$/;

function causalAttempts(signature: string, count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    retryNumber: i,
    failedAt: new Date(NOW.getTime() - (count - i) * 60_000).toISOString(),
    errorSummary: "same causal failure",
    failureSignature: signature,
  }));
}

async function insertRunningStep(db: Db, runId: string, metadata: Record<string, unknown>, retryCount = 0) {
  const [row] = await db.insert(workflowStepRuns).values({
    workflowRunId: runId, stepId: `s-${randomUUID().slice(0, 8)}`, status: "running",
    startedAt: new Date(NOW.getTime() - 60_000), retryCount, metadata,
  }).returning();
  return row;
}

function makeHarnessApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", runHarnessRoutes(db));
  return app;
}

function postRoute(db: Db, runId: string, actor: Express.Request["actor"], body: Record<string, unknown>) {
  return request(makeHarnessApp(db, actor)).post(`/api/heartbeat-runs/${runId}/harness/route`).send(body);
}

const agentActor = (agentId: string, companyId: string, runId: string): Express.Request["actor"] => ({
  type: "agent", agentId, companyId, runId, source: "agent_jwt",
});

describeEP("harness-s1a failure streak", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let otherAgentId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("harness-s1a-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    otherCompanyId = randomUUID();
    agentId = randomUUID();
    otherAgentId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "StreakCo", status: "active", issuePrefix: "STK" },
      { id: otherCompanyId, name: "OtherCo", status: "active", issuePrefix: "OTH" },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Worker", adapterType: "pi_local", adapterConfig: { provider: "anthropic", model: "claude-sonnet-4-6" }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 4 } } },
      { id: otherAgentId, companyId: otherCompanyId, name: "OtherWorker", adapterType: "pi_local", adapterConfig: { provider: "anthropic", model: "claude-sonnet-4-6" }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 4 } } },
    ]);
  }, 60_000);

  afterEach(async () => {
    await db.delete(workflowTransitionEvents);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
  });
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  it("appendRetryAttempt keeps legacy entries exactly 3-keyed (Rust parity) and computes legacy streaks", () => {
    const history = [{ retryNumber: 0, failedAt: "2026-12-13T00:00:00.000Z", errorSummary: "err 1" }, { bad: true }];
    const out = appendRetryAttempt(history, { retryNumber: 1, failedAt: null, errorSummary: "boom" });
    expect(out).toHaveLength(2);
    for (const entry of out) expect(Object.keys(entry).sort()).toEqual(["errorSummary", "failedAt", "retryNumber"]);
    expect(out[1]).toEqual({ retryNumber: 1, failedAt: null, errorSummary: "boom" });

    expect(computeConsecutiveSameFailureStreak([
      { retryNumber: 0, errorSummary: "build failed at line 12" },
      { retryNumber: 1, errorSummary: "build failed at line 47" },
    ])).toBe(2); // legacy string-only JSONB rows: line numbers collapse to one summary key
    expect(computeConsecutiveSameFailureStreak([
      { retryNumber: 0, errorSummary: "permission denied" },
      { retryNumber: 1, errorSummary: "missing file" },
    ])).toBe(1);
    expect(computeConsecutiveSameFailureStreak([
      { retryNumber: 0, failureClass: "rate_limit", errorSummary: "429 too many requests" },
      { retryNumber: 1, failureClass: "rate_limit", errorSummary: "429 too many requests" },
    ])).toBe(0); // the latest attempt itself is transient
    expect(computeConsecutiveSameFailureStreak([
      { retryNumber: 0, errorCode: "tool_bug", errorSummary: "boom" },
      { retryNumber: 1, failureClass: "timeout", errorSummary: "timed out" },
      { retryNumber: 2, errorCode: "tool_bug", errorSummary: "boom" },
    ])).toBe(2); // transient middle attempt neither inflates nor breaks the streak
    expect(computeConsecutiveSameFailureStreak(null)).toBe(0);
    expect(computeConsecutiveSameFailureStreak([])).toBe(0);
  });

  it("extractRetryFailureDetails reads producer failure shapes and falls back to explicit codes", () => {
    const fromToolResult = extractRetryFailureDetails({ toolResult: { failure: { code: "INPUT_Contract", category: "Causal" } } }, null);
    expect(fromToolResult.errorCode).toBe("input_contract");
    expect(fromToolResult.failureClass).toBe("causal");
    expect(fromToolResult.failureSignature).toMatch(SIG_RE);
    const fromDispatch = extractRetryFailureDetails({ toolInvocation: { dispatchFailure: { schemaVersion: 1, code: "rate_limit", retryability: "transient" } } }, null);
    expect(fromDispatch.errorCode).toBe("rate_limit");
    expect(extractRetryFailureDetails(null, "err", "PROCESS_LOST")).toMatchObject({ errorCode: "process_lost" });
    expect(extractRetryFailureDetails({}, null)).toEqual({});
  });

  it("scheduleWorkflowStepRetry persists structured failure fields while resetting lastDispatchErrorAt", async () => {
    const stepId = `tool-${randomUUID().slice(0, 6)}`;
    const { runId } = await setupWorkflow(db, companyId, [
      { id: stepId, type: "tool", toolNames: ["t"], onFailure: "retry", maxRetries: 2 },
    ]);
    const reqId = `req-${randomUUID()}`;
    const observed: Record<string, unknown> = {
      toolResult: { success: false, failure: { schemaVersion: 1, code: "INPUT_CONTRACT", retryability: "permanent", category: "causal_logic" } },
    };
    const [stepRun] = await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId, status: "failed", lastDispatchRequestId: reqId,
      completedAt: new Date(), lastDispatchErrorAt: new Date(), lastDispatchErrorSummary: "boom",
      metadata: observed,
    }).returning();

    const result = await scheduleWorkflowStepRetry(db, {
      companyId, workflowRunId: runId, stepRunId: stepRun.id,
      retryNumber: 1, maxRetries: 2, delaySeconds: 0,
      observedStatus: "failed", observedRetryCount: 0,
      observedCompletedAt: stepRun.completedAt, observedLastDispatchRequestId: reqId,
      observedMetadataSnapshot: observed, errorSummary: "tool failed",
    });
    expect(result.result).toBe("scheduled");

    const [after] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRun.id));
    expect(after.status).toBe("pending");
    expect(after.lastDispatchErrorAt).toBeNull(); // scheduler resets it; the streak must still be derivable
    const metadata = after.metadata as Record<string, unknown>;
    expect(metadata.toolResult).toBeUndefined();
    const history = metadata.workflowRetryAttempts as Array<Record<string, unknown>>;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ errorCode: "input_contract", failureClass: "causal_logic", errorSummary: "tool failed" });
    expect(String(history[0].failureSignature)).toMatch(SIG_RE);
  });

  it("harness-summary derives g2_challenge from workflowRetryAttempts even after lastDispatchErrorAt reset", async () => {
    const { runId } = await setupWorkflow(db, companyId, [{ id: "s", type: "tool", toolNames: ["t"] }]);
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));

    const identical = await insertRunningStep(db, runId, { workflowRetryAttempts: causalAttempts(SIG_A, 2) }, 2);
    expect(buildWorkflowRunHarnessSummary(run, [identical], NOW, THRESHOLDS).advisorGate).toBe("g2_challenge");

    const distinct = await insertRunningStep(db, runId, {
      workflowRetryAttempts: [
        { retryNumber: 0, errorSummary: "cause A", failureSignature: SIG_A },
        { retryNumber: 1, errorSummary: "cause B", failureSignature: SIG_B },
      ],
    }, 2);
    expect(buildWorkflowRunHarnessSummary(run, [distinct], NOW, THRESHOLDS).advisorGate).toBe("none");

    const transient = await insertRunningStep(db, runId, {
      workflowRetryAttempts: [
        { retryNumber: 0, failureClass: "rate_limit", errorSummary: "429" },
        { retryNumber: 1, failureClass: "rate_limit", errorSummary: "429" },
      ],
    }, 2);
    expect(buildWorkflowRunHarnessSummary(run, [transient], NOW, THRESHOLDS).advisorGate).toBe("none");

    for (const attempts of [null, "bad"] as unknown[]) { // P1: defined non-array attempts fail closed to 0
      const bogus = { ...identical, metadata: { workflowRetryAttempts: attempts }, retryCount: 3, lastDispatchErrorAt: new Date(NOW.getTime() - 30_000) };
      expect(buildWorkflowRunHarnessSummary(run, [bogus], NOW, THRESHOLDS).advisorGate).toBe("none"); // never legacy retryCount 3
    }
  });

  it("POST /heartbeat-runs/:runId/harness/route overrides client-reported consecutiveErrors", async () => {
    const { runId } = await setupWorkflow(db, companyId, [{ id: "spoof", type: "tool", toolNames: ["t"] }]);
    const cleanStep = await insertRunningStep(db, runId, { workflowRetryAttempts: [] }, 0);
    const hotStep = await insertRunningStep(db, runId, { workflowRetryAttempts: causalAttempts(SIG_A, 2) }, 2);
    const heartbeatFor = async (stepRunId: string | null) => {
      const [row] = await db.insert(heartbeatRuns).values({
        companyId, agentId, status: "running", workflowStepRunId: stepRunId, contextSnapshot: {},
      }).returning();
      return row;
    };

    const cleanRun = await heartbeatFor(cleanStep.id);
    const spoofed = await postRoute(db, cleanRun.id, agentActor(agentId, companyId, cleanRun.id), {
      taskSummary: "fix the bug", consecutiveErrors: 5, subtaskCount: 2, independentTargets: ["a.ts", "b.ts"],
    });
    expect(spoofed.status).toBe(200);
    expect(spoofed.body.metrics.consecutiveErrors).toBe(0); // never trusts the client value
    expect(spoofed.body.route).not.toBe("forced_split");

    const hotRun = await heartbeatFor(hotStep.id);
    const understated = await postRoute(db, hotRun.id, agentActor(agentId, companyId, hotRun.id), {
      taskSummary: "fix the bug", consecutiveErrors: 0, subtaskCount: 2, independentTargets: ["a.ts", "b.ts"],
    });
    expect(understated.status).toBe(200);
    expect(understated.body.metrics.consecutiveErrors).toBe(2);
    expect(understated.body.route).toBe("forced_split");
  });

  it("cross-company workflowStepRunId never leaks the streak across tenants", async () => {
    const { runId: otherRunId } = await setupWorkflow(db, otherCompanyId, [{ id: "fenced", type: "tool", toolNames: ["t"] }]);
    const foreignStep = await insertRunningStep(db, otherRunId, { workflowRetryAttempts: causalAttempts(SIG_A, 2) }, 2);

    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, status: "running", workflowStepRunId: foreignStep.id, contextSnapshot: {},
    }).returning();

    const res = await postRoute(db, run.id, agentActor(agentId, companyId, run.id), {
      taskSummary: "fix the bug", consecutiveErrors: 2, subtaskCount: 2, independentTargets: ["a.ts", "b.ts"],
    });
    expect(res.status).toBe(200);
    expect(res.body.metrics.consecutiveErrors).toBe(0); // tenant fence: the other company's step is invisible
    expect(res.body.route).not.toBe("forced_split");
  });
});
