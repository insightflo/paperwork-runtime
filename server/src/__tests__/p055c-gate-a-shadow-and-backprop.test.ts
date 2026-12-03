import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { CHECKPOINT_PAUSE_SCHEMA_VERSION } from "../services/workflow/checkpoint-boot-resume.js";
import { buildGateAEvidenceForStep } from "../services/workflow/decision-gate-a-evaluator.js";
import { recordDecisionGateOutcome } from "../services/workflow/decision-gate-outcome-backprop.js";
import { decisionGateOutcomePayloadSchema, decisionGateVerdictPayloadSchema } from "../services/workflow/decision-gate-promotion.js";
import { extractDecisionGateSignatureFromEnvelope } from "../services/workflow/decision-gate-signature.js";
import {
  DECISION_GATE_LAYER, DECISION_GATE_OUTCOME_EVENT_TYPE, DECISION_GATE_VERDICT_EVENT_TYPE,
  insertDecisionGateOutcome, insertDecisionGateVerdict, verdictIdempotencyKey,
} from "../services/workflow/decision-gate-store.js";
import { reconcileWorkflow } from "../services/workflow/reconciler.js";
import { scheduleWorkflowStepRetry } from "../services/workflow/step-retry-scheduler.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p055c-shadow-");
  db = createDb(embedded.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end(); await embedded?.cleanup(); });
beforeEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const okChatResponse = (verdict: Record<string, unknown>) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) }, finish_reason: "stop" }] }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });

function stubGateAEnv(missionId: string, mode?: "shadow" | "on", sharpMode: "shadow" | "on" = "shadow") {
  vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", missionId);
  if (mode) vi.stubEnv("PAPERCLIP_DECISION_GATE_A_MODE", mode);
  vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", sharpMode);
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL", "https://llm.example.test/v1");
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY", "gate-a-shadow-key");
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_MODEL", "model-a");
}

async function seedStallWorld(opts: {
  runStatus?: string; stepStatus?: string; issueStatus?: string; iterationIndex?: number;
  retryCount?: number; runMetadata?: Record<string, unknown>; stepMetadata?: Record<string, unknown>;
} = {}) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
  const workflowId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID();
  const issueId = opts.issueStatus ? randomUUID() : null;
  const now = new Date();
  await db.insert(companies).values({ id: companyId, name: "GateA Co", issuePrefix: companyId.replace(/-/g, "").slice(0, 10) });
  await db.insert(agents).values({ id: agentId, companyId, name: "gatea-agent" });
  await db.insert(missions).values({ id: missionId, companyId, title: "GateA", status: "active", ownerAgentId: agentId });
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: "wf",
    stepsJson: [{ id: "fetch", name: "Fetch", type: "tool", toolName: "http_fetch" }, { id: "summarize", name: "Summarize", type: "agent", assigneeAgentId: agentId, dependencies: ["fetch"] }],
  });
  if (issueId) {
    await db.insert(issues).values({ id: issueId, companyId, missionId, title: "Blocked step", status: opts.issueStatus!, assigneeAgentId: agentId });
  }
  await db.insert(workflowRuns).values({
    id: workflowRunId, companyId, missionId, workflowId, status: opts.runStatus ?? "running",
    input: {}, triggeredBy: agentId, startedAt: now, metadata: opts.runMetadata ?? {},
  });
  await db.insert(workflowStepRuns).values([
    {
      id: stepRunId, workflowRunId, stepId: "fetch", status: opts.stepStatus ?? "failed", issueId,
      executionGeneration: 1, retryCount: opts.retryCount ?? 0, iterationIndex: opts.iterationIndex ?? 0, completedAt: now,
      metadata: opts.stepMetadata ?? { toolResult: { failure: { code: "COLLECT_TIMEOUT", category: "network" }, data: { checks: [{ id: "conn", ok: false }] } } },
    },
    { id: randomUUID(), workflowRunId, stepId: "summarize", status: "pending", executionGeneration: 1, retryCount: 0, iterationIndex: 0 },
  ]);
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, workflowRunId));
  const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
  return { companyId, agentId, missionId, workflowId, workflowRunId, stepRunId, issueId, now, run: run!, stepRun: stepRun! };
}

describe("P0-55c Stage 2: Gate A shadow observation, anti-spam, and wait backprop", () => {
  it("makes 0 provider calls and writes 0 decision_gate rows in default off mode", async () => {
    await seedStallWorld();
    const fetchMock = vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "unused" }));
    vi.stubGlobal("fetch", fetchMock);
    const summary = await reconcileWorkflow(db);
    expect(summary.gateAStallsEvaluated).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER))).toHaveLength(0);
  });

  it("observes mid-DAG, failed-run, checkpointPause, and blocked-issue stalls without mutating DB state", async () => {
    const mid = await seedStallWorld({ runStatus: "running", stepStatus: "failed" });
    const failedRun = await seedStallWorld({ runStatus: "failed", stepStatus: "failed" });
    const paused = await seedStallWorld({
      runStatus: "running", stepStatus: "running",
      runMetadata: { checkpointPause: { schemaVersion: CHECKPOINT_PAUSE_SCHEMA_VERSION, pausedAt: new Date().toISOString() } },
    });
    const blocked = await seedStallWorld({ runStatus: "running", stepStatus: "pending", issueStatus: "blocked", stepMetadata: {} });

    const blockedEv = await buildGateAEvidenceForStep(db, {
      run: blocked.run, stepRun: blocked.stepRun, stepDef: { id: "fetch", name: "Fetch", type: "tool", toolName: "http_fetch" },
      steps: [], issueBlocked: true, now: blocked.now,
    });
    const byAction = new Map(blockedEv.availableActions.map((a) => [a.action, a]));
    expect(blockedEv.error.code).toBe("issue_blocked");
    for (const dis of ["continue", "rerun_step", "wait"] as const) expect(byAction.get(dis)?.eligible).toBe(false);
    expect(byAction.get("escalate")?.eligible).toBe(true);

    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", [mid.missionId, failedRun.missionId, paused.missionId, blocked.missionId].join(","));
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL", "https://llm.example.test/v1");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY", "shadow-all");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_MODEL", "model-a");

    const fetchMock = vi.fn(async () => okChatResponse({ action: "escalate", reason: "shadow observe", confidence: 0.8 }));
    vi.stubGlobal("fetch", fetchMock);
    const s1 = await reconcileWorkflow(db);
    expect(s1.gateAStallsEvaluated).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Repeat tick hits idempotency pre-check -> 0 extra LLM calls
    const s2 = await reconcileWorkflow(db);
    expect(s2.gateAStallsEvaluated).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Shadow invariance: zero workflow mutations and zero operator cards
    for (const id of [mid.workflowRunId, paused.workflowRunId, blocked.workflowRunId]) {
      const [r] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, id));
      expect(r?.status).toBe("running");
    }
    expect(await db.select().from(operatorDecisions)).toHaveLength(0);
  });

  it("skips unclassified failures, active rework, active retry waits, and yields to Gate C on iteration > 0", async () => {
    const unclassified = await seedStallWorld({ stepMetadata: {} });
    const rework = await seedStallWorld({ issueStatus: "in_progress" });
    await db.insert(workflowStepRuns).values({
      id: randomUUID(), workflowRunId: rework.workflowRunId, stepId: "rework_step", status: "running",
      issueId: rework.issueId, executionGeneration: 1, retryCount: 0, iterationIndex: 1,
    });
    const retryWait = await seedStallWorld({
      stepMetadata: {
        toolResult: { failure: { code: "COLLECT_TIMEOUT", category: "network" } },
        workflowRetry: { state: "waiting", retryNumber: 1, maxRetries: 5, nextEligibleAt: new Date(Date.now() + 60_000).toISOString(), sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: null },
      },
    });
    const gateCYield = await seedStallWorld({ iterationIndex: 1 });
    await insertDecisionGateVerdict(db, {
      gate: "C", signatureKey: "dg.sig.v1:C:000000000000000000000000", evidenceHash: "b".repeat(64),
      attempt: { companyId: gateCYield.companyId, missionId: gateCYield.missionId, workflowRunId: gateCYield.workflowRunId, stepRunId: gateCYield.stepRunId, executionGeneration: 1, iterationIndex: 1, retryCount: 0 },
      action: "rerun_step", decisionSource: "tier2", providerId: "gate-c", sharpMode: "shadow",
    });

    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", [unclassified.missionId, rework.missionId, retryWait.missionId, gateCYield.missionId].join(","));
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL", "https://llm.example.test/v1");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY", "skip-key");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_MODEL", "model-a");

    const fetchMock = vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "unused" }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await reconcileWorkflow(db);
    expect(res.gateAStallsEvaluated).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accumulates 5-sample Gate A Sharp promotion readiness and settles wait verdicts via workflow_step_retry_scheduled", async () => {
    const w = await seedStallWorld();
    stubGateAEnv(w.missionId, "shadow", "shadow");
    const ev = await buildGateAEvidenceForStep(db, {
      run: w.run, stepRun: w.stepRun, stepDef: { id: "fetch", name: "Fetch", type: "tool", toolName: "http_fetch" },
      steps: [], now: w.now,
    });
    const sig = extractDecisionGateSignatureFromEnvelope({ gate: "A", evidence: ev, stepKind: "tool", workflowMode: "static_dag" });
    expect(sig.promotable).toBe(true);
    if (!sig.promotable) return;

    for (let i = 0; i < 5; i += 1) {
      const attempt = { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId, stepRunId: w.stepRunId, executionGeneration: 0, iterationIndex: i, retryCount: 0 };
      const v = await insertDecisionGateVerdict(db, { gate: "A", signatureKey: sig.signatureKey, evidenceHash: ev.evidenceHash, attempt, action: "rerun_step", decisionSource: "tier2", providerId: "seed", sharpMode: "shadow" });
      await insertDecisionGateOutcome(db, { companyId: w.companyId, verdictEventId: v.id, outcomeClass: "success", verification: { kind: "exact_attempt_terminal_state", observedStatus: "completed", observedExecutionGeneration: 0, observedIterationIndex: i, observedRetryCount: 0 } });
    }
    vi.stubGlobal("fetch", vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "transient timeout" })));
    await reconcileWorkflow(db);

    const [vRow] = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, w.companyId), eq(workflowTransitionEvents.idempotencyKey, verdictIdempotencyKey("A", { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId, stepRunId: w.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0 })),
    ));
    expect(decisionGateVerdictPayloadSchema.parse(vRow?.payload).shadowSharpCandidate).toMatchObject({ action: "rerun_step", samples: 5, agreement: true });

    // Wait backprop: success and isolated provider_throttle
    for (const outcomeCase of ["success", "throttle"] as const) {
      const wWait = await seedStallWorld();
      const attempt = { companyId: wWait.companyId, missionId: wWait.missionId, workflowRunId: wWait.workflowRunId, stepRunId: wWait.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0 };
      const vWait = await insertDecisionGateVerdict(db, { gate: "A", signatureKey: sig.signatureKey, evidenceHash: ev.evidenceHash, attempt, action: "wait", decisionSource: "tier2", providerId: "t2", sharpMode: "on" });
      await scheduleWorkflowStepRetry(db, {
        companyId: wWait.companyId, workflowRunId: wWait.workflowRunId, stepRunId: wWait.stepRunId,
        retryNumber: 1, maxRetries: 5, delaySeconds: 60, observedStatus: "failed", observedRetryCount: 0,
        observedCompletedAt: wWait.stepRun.completedAt, observedLastDispatchRequestId: null,
        observedMetadataSnapshot: wWait.stepRun.metadata ?? {}, errorSummary: "COLLECT_TIMEOUT", observedExecutionGeneration: 1,
      });
      if (outcomeCase === "success") {
        await db.update(workflowStepRuns).set({ status: "completed", completedAt: new Date() }).where(eq(workflowStepRuns.id, wWait.stepRunId));
      } else {
        await db.update(workflowStepRuns).set({ status: "failed", completedAt: new Date() }).where(eq(workflowStepRuns.id, wWait.stepRunId));
        await db.insert(heartbeatRuns).values({ companyId: wWait.companyId, agentId: wWait.agentId, status: "failed", errorCode: "provider_throttle", workflowStepRunId: wWait.stepRunId, workflowExecutionGeneration: 1 });
      }
      expect(await recordDecisionGateOutcome(db, { companyId: wWait.companyId, workflowRunId: wWait.workflowRunId, stepRunId: wWait.stepRunId })).toBe(1);
      const [out] = await db.select().from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, wWait.companyId), eq(workflowTransitionEvents.eventType, DECISION_GATE_OUTCOME_EVENT_TYPE)));
      const parsedOut = decisionGateOutcomePayloadSchema.parse(out?.payload);
      expect(parsedOut.verdictEventId).toBe(vWait.id);
      expect(parsedOut).toMatchObject(outcomeCase === "success" ? { outcomeClass: "success" } : { outcomeClass: "isolated", isolatedReason: "provider_throttle" });
    }
  });
});
