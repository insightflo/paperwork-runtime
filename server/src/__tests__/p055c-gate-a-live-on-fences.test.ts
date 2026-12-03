import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, missions, operatorDecisions, toolDefinitions,
  workflowDefinitions, workflowRunDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { humanReviewPacketSchema } from "@paperclipai/shared/validators/human-review";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resetReviewedPolicies, TEST_REVIEWED_POLICIES } from "./helpers/workflow-resume-apply-fixture.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { TERMINAL_RESUME_OPTION_ID } from "../services/missions/terminal-resume-from-decision.js";
import { CHECKPOINT_PAUSE_SCHEMA_VERSION } from "../services/workflow/checkpoint-boot-resume.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS } from "../services/workflow/checkpoint-model-flag.js";
import { buildGateAEvidenceForStep } from "../services/workflow/decision-gate-a-evaluator.js";
import { executeGateAVerdict } from "../services/workflow/decision-gate-a-executor.js";
import { extractDecisionGateSignatureFromEnvelope } from "../services/workflow/decision-gate-signature.js";
import {
  DECISION_GATE_LAYER, DECISION_GATE_SHARP_PROVIDER_ID, DECISION_GATE_VERDICT_EVENT_TYPE,
  insertDecisionGateOutcome, insertDecisionGateVerdict, loadDecisionGatePromotionState,
} from "../services/workflow/decision-gate-store.js";
import { setWorkflowToolStepExecutor } from "../services/workflow/dag-engine.js";
import { createWorkflowRun } from "../services/workflow/workflow-store.js";
import { reconcileWorkflow } from "../services/workflow/reconciler.js";
import { readWorkflowRetryMetadata } from "../services/workflow/retry-policy.js";

vi.mock("../services/workflow/resume/reviewed-policy.js", async () => {
  const helper = await import("./helpers/workflow-resume-apply-fixture.js");
  return { REVIEWED_RESUME_POLICIES: helper.TEST_REVIEWED_POLICIES };
});

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p055c-live-");
  db = createDb(embedded.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end(); await embedded?.cleanup(); });
beforeEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); resetReviewedPolicies(); setWorkflowToolStepExecutor(null); });

const okChatResponse = (verdict: Record<string, unknown>) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) }, finish_reason: "stop" }] }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });

function stubLiveEnv(missionId: string, sharpMode: "shadow" | "on" = "shadow") {
  vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", missionId);
  vi.stubEnv("PAPERCLIP_DECISION_GATE_A_MODE", "on");
  vi.stubEnv("PAPERCLIP_DECISION_GATE_A_EXECUTE_ENABLED", "1");
  vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", sharpMode);
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL", "https://llm.example.test/v1");
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY", "gate-a-live-key");
  vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_MODEL", "model-a");
}

async function seedLiveWorld(opts: {
  missionStatus?: string; runStatus?: string; stepType?: "agent" | "tool"; retryCount?: number;
  withSkippedChild?: boolean; pauseAgeHours?: number; deliveryTool?: boolean; withCompletedSibling?: boolean;
} = {}) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID(), stepRunId = randomUUID();
  const now = new Date(), pauseAt = new Date(now.getTime() - (opts.pauseAgeHours ?? 0) * 3_600_000);
  await db.insert(companies).values({ id: companyId, name: "Live Co", issuePrefix: companyId.replace(/-/g, "").slice(0, 10) });
  await db.insert(agents).values({ id: agentId, companyId, name: "live-agent" });
  await db.insert(missions).values({ id: missionId, companyId, title: "Live", status: opts.missionStatus ?? "active", ownerAgentId: agentId });
  if (opts.deliveryTool) {
    await db.insert(toolDefinitions).values({ companyId, name: "deliver_ext", adapterType: "http", adapterConfig: { sideEffect: "external_mutation" } });
  }
  const steps = opts.stepType === "agent"
    ? [{ id: "step1", name: "Step 1", type: "agent", assigneeAgentId: agentId },
       ...(opts.withSkippedChild ? [{ id: "step2", name: "Step 2", type: "agent", assigneeAgentId: agentId, dependencies: ["step1"] }] : [])]
    : [{ id: "step1", name: "Step 1", type: "tool", toolName: opts.deliveryTool ? "deliver_ext" : "http_fetch" },
       ...(opts.withSkippedChild ? [{ id: "step2", name: "Step 2", type: "agent", assigneeAgentId: agentId, dependencies: ["step1"] }] : [])];
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "wf", stepsJson: steps });
  const createdRun = await createWorkflowRun(db, { companyId, missionId, workflowId, triggeredBy: agentId });
  const runId = createdRun.id;
  if (opts.withCompletedSibling) {
    const later = new Date(Date.now() + 5_000);
    await db.insert(workflowRuns).values({ companyId, missionId, workflowId, status: "completed", input: {}, triggeredBy: agentId, createdAt: later, startedAt: later, completedAt: later });
  }
  await db.update(workflowRuns).set({
    status: opts.runStatus ?? "running", startedAt: pauseAt, completedAt: opts.runStatus === "failed" ? pauseAt : null,
    metadata: opts.pauseAgeHours !== undefined ? { checkpointPause: { schemaVersion: CHECKPOINT_PAUSE_SCHEMA_VERSION, pausedAt: pauseAt.toISOString() } } : {},
  }).where(eq(workflowRuns.id, runId));
  await db.insert(workflowStepRuns).values([
    {
      id: stepRunId, workflowRunId: runId, stepId: "step1", status: opts.deliveryTool ? "completed" : "failed",
      executionGeneration: 1, retryCount: opts.retryCount ?? 0, iterationIndex: 0, completedAt: pauseAt,
      metadata: { toolResult: { failure: { code: "COLLECT_TIMEOUT", category: "network" }, data: { checks: [{ id: "conn", ok: false }] } } },
    },
    ...(opts.withSkippedChild ? [{ id: randomUUID(), workflowRunId: runId, stepId: "step2", status: "skipped", executionGeneration: 1, retryCount: 0, iterationIndex: 0, metadata: { failureCascadeSkipped: true } }] : []),
  ]);
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
  const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
  return { companyId, agentId, missionId, workflowId, runId, stepRunId, now, steps, run: run!, stepRun: stepRun! };
}

describe("P0-55c Stage 2: Gate A live execution, Tier-3 Sharp auto-wire, and safety fences", () => {
  it("executes rerun_step, continue, wait(backoff), and idempotent P0-61 escalate card with operator resume resolution", async () => {
    const wRerun = await seedLiveWorld({ stepType: "agent" });
    stubLiveEnv(wRerun.missionId);
    vi.stubGlobal("fetch", vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "rerun failed step" })));
    await reconcileWorkflow(db);
    const [sRerun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, wRerun.stepRunId));
    expect(["pending", "running"]).toContain(sRerun?.status);
    expect(sRerun?.retryCount).toBe(1);

    const wCont = await seedLiveWorld({ runStatus: "failed", stepType: "agent", withSkippedChild: true });
    stubLiveEnv(wCont.missionId);
    vi.stubGlobal("fetch", vi.fn(async () => okChatResponse({ action: "continue", reason: "resume failed dag" })));
    await reconcileWorkflow(db);
    const [rCont] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, wCont.runId));
    const contSteps = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, wCont.runId));
    expect(rCont?.status).toBe("running");
    expect(contSteps.every((s) => s.status !== "failed" && s.status !== "skipped")).toBe(true);

    const wWait = await seedLiveWorld({ runStatus: "running", stepType: "tool" });
    stubLiveEnv(wWait.missionId);
    vi.stubGlobal("fetch", vi.fn(async () => okChatResponse({ action: "wait", reason: "backoff 10m", backoffMinutes: 10 })));
    await reconcileWorkflow(db);
    const [sWait] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, wWait.stepRunId));
    const retryMeta = readWorkflowRetryMetadata((sWait?.metadata as Record<string, unknown>)?.workflowRetry);
    expect([sWait?.status, retryMeta?.state, retryMeta?.retryNumber]).toEqual(["pending", "waiting", 1]);
    // Due retry release via reconcileWorkflow
    const nextMeta = { ...(sWait?.metadata as Record<string, unknown>), workflowRetry: { ...retryMeta, nextEligibleAt: new Date(Date.now() - 5_000).toISOString() } };
    await db.update(workflowStepRuns).set({ metadata: nextMeta }).where(eq(workflowStepRuns.id, wWait.stepRunId));
    setWorkflowToolStepExecutor(() => Promise.resolve({ accepted: true }));
    expect((await reconcileWorkflow(db)).retryReconciliationsReleased).toBeGreaterThanOrEqual(1);
    setWorkflowToolStepExecutor(null);

    // Escalate creates idempotent P0-61 card and resolves resume-this-run cleanly
    const wEsc = await seedLiveWorld({ runStatus: "failed", stepType: "agent" });
    const [runDef] = await db.select({ definitionHash: workflowRunDefinitions.definitionHash }).from(workflowRunDefinitions).where(eq(workflowRunDefinitions.workflowRunId, wEsc.runId));
    TEST_REVIEWED_POLICIES.push({
      schemaVersion: 1, companyId: wEsc.companyId, definitionHash: runDef!.definitionHash,
      steps: { step1: { effect: "none", toolBindings: [] } }, requiredGateStepIds: [], publicationStepIds: [], generationStepIds: [],
    });
    stubLiveEnv(wEsc.missionId);
    vi.stubEnv("PAPERCLIP_WORKFLOW_RESUME_SIGNING_KEY", createHash("sha256").update("gate-a-resume-key").digest("hex"));
    vi.stubGlobal("fetch", vi.fn(async () => okChatResponse({
      action: "escalate", reason: "operator decision needed",
      proposedOptions: [
        { action: "resume_run", label: "재개", outcomeSummary: "실패 단계부터 재개합니다.", recommended: true, recommendationReason: "복구 가능" },
        { action: "cancel_mission", label: "취소", outcomeSummary: "미션을 종결합니다.", recommended: false },
      ],
    })));
    await reconcileWorkflow(db);
    await reconcileWorkflow(db);
    const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, wEsc.companyId));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.sourceType).toBe("workflow_gate_a_escalation");
    expect(humanReviewPacketSchema.safeParse(cards[0]!.definition.humanReview).success).toBe(true);
    const resolved = await operatorDecisionWriteService(db).resolve(cards[0]!.id, { actionId: "submit", selectedOptionIds: [TERMINAL_RESUME_OPTION_ID], comment: null }, "board-op");
    expect(resolved.applied).toBe(true);
    const [rEsc] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, wEsc.runId));
    expect(rEsc?.status).toBe("running");
  });

  it("executes Tier-3 Sharp in 0ms with 0 fetch calls and immediately demotes on failure", async () => {
    const w = await seedLiveWorld({ stepType: "tool" });
    stubLiveEnv(w.missionId, "on");
    const ev = await buildGateAEvidenceForStep(db, { run: w.run, stepRun: w.stepRun, stepDef: w.steps[0] as never, steps: w.steps as never, now: w.now });
    const sig = extractDecisionGateSignatureFromEnvelope({ gate: "A", evidence: ev, stepKind: "tool", workflowMode: "static_dag" });
    expect(sig.promotable).toBe(true);
    if (!sig.promotable) return;

    for (let i = 0; i < 5; i += 1) {
      const attempt = { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.runId, stepRunId: w.stepRunId, executionGeneration: 0, iterationIndex: i, retryCount: 0 };
      const v = await insertDecisionGateVerdict(db, { gate: "A", signatureKey: sig.signatureKey, evidenceHash: ev.evidenceHash, attempt, action: "rerun_step", decisionSource: "tier2", providerId: "seed", sharpMode: "on" });
      await insertDecisionGateOutcome(db, { companyId: w.companyId, verdictEventId: v.id, outcomeClass: "success", verification: { kind: "exact_attempt_terminal_state", observedStatus: "completed", observedExecutionGeneration: 0, observedIterationIndex: i, observedRetryCount: 0 } });
    }
    const fetchMock = vi.fn(async () => okChatResponse({ action: "escalate", reason: "should not be called" }));
    vi.stubGlobal("fetch", fetchMock);
    await reconcileWorkflow(db);
    expect(fetchMock).not.toHaveBeenCalled();
    const [sharpVerdict] = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, w.companyId), eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
      eq(workflowTransitionEvents.eventType, DECISION_GATE_VERDICT_EVENT_TYPE), eq(workflowTransitionEvents.executionGeneration, 1),
    ));
    expect((sharpVerdict?.payload as Record<string, unknown>)?.providerId).toBe(DECISION_GATE_SHARP_PROVIDER_ID);

    // Real failure demotes Sharp immediately with cooldownRemaining: 3
    await db.update(workflowStepRuns).set({ status: "failed", completedAt: new Date() }).where(eq(workflowStepRuns.id, w.stepRunId));
    await reconcileWorkflow(db);
    const state = await loadDecisionGatePromotionState(db, { companyId: w.companyId, signatureKey: sig.signatureKey });
    expect(state).toMatchObject({ demoted: true, cooldownRemaining: 3, promotable: false });
  });

  it("enforces attempt cap, pause TTL, P0-33/P0-46/published fences, and fails closed on provider errors or bad actions", async () => {
    const capped = await seedLiveWorld({ retryCount: CHECKPOINT_MAX_STEP_ATTEMPTS });
    const expired = await seedLiveWorld({ pauseAgeHours: 96 });
    const termMission = await seedLiveWorld({ missionStatus: "completed" });
    const fencedRun = await seedLiveWorld({ runStatus: "failed", withCompletedSibling: true });
    const published = await seedLiveWorld({ deliveryTool: true });
    const errWorld = await seedLiveWorld();

    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", [capped, expired, termMission, fencedRun, published, errWorld].map((x) => x.missionId).join(","));
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_MODE", "on");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_EXECUTE_ENABLED", "1");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL", "https://llm.example.test/v1");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY", "fences-key");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_MODEL", "model-a");

    const fetchMock = vi.fn(async () => new Response("err", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await reconcileWorkflow(db);

    // Capped step creates 1 escalation card with 0 LLM calls; expired/terminal/fenced create 0 cards
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, capped.companyId))).toHaveLength(1);
    for (const noCard of [expired, termMission, fencedRun]) {
      expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, noCard.companyId))).toHaveLength(0);
    }
    // Provider HTTP 500 fails closed to P0-61 escalation card
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, errWorld.companyId))).toHaveLength(1);

    // Direct executor fence verification for P0-33, P0-46, published step, invalid wait, and ineligible close
    for (const fenced of [termMission, fencedRun]) {
      const ev = await buildGateAEvidenceForStep(db, { run: fenced.run, stepRun: fenced.stepRun, stepDef: fenced.steps[0] as never, steps: fenced.steps as never, now: fenced.now });
      expect(ev.availableActions.find((a) => a.action === "rerun_step")?.eligible).toBe(false);
      const res = await executeGateAVerdict(db, { run: fenced.run, stepRun: fenced.stepRun, steps: fenced.steps as never, stepDef: fenced.steps[0] as never, evidence: ev, verdict: { action: "rerun_step", reason: "try", providerId: "t", latencyMs: 0, shadow: false }, attempt: { companyId: fenced.companyId, missionId: fenced.missionId, workflowRunId: fenced.runId, stepRunId: fenced.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0 }, now: fenced.now, pauseStartedAt: fenced.now });
      expect(res.executed).toBe(false);
    }
    const pubEv = await buildGateAEvidenceForStep(db, { run: published.run, stepRun: published.stepRun, stepDef: published.steps[0] as never, steps: published.steps as never, now: published.now });
    expect(pubEv.availableActions.find((a) => a.action === "rerun_step")?.eligible).toBe(false);
    const badWait = await seedLiveWorld();
    const badWaitEv = await buildGateAEvidenceForStep(db, { run: badWait.run, stepRun: badWait.stepRun, stepDef: badWait.steps[0] as never, steps: badWait.steps as never, now: badWait.now });
    const badWaitRes = await executeGateAVerdict(db, { run: badWait.run, stepRun: badWait.stepRun, steps: badWait.steps as never, stepDef: badWait.steps[0] as never, evidence: badWaitEv, verdict: { action: "wait", reason: "missing backoff", providerId: "t", latencyMs: 0, shadow: false }, attempt: { companyId: badWait.companyId, missionId: badWait.missionId, workflowRunId: badWait.runId, stepRunId: badWait.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0 }, now: badWait.now, pauseStartedAt: badWait.now });
    expect(badWaitRes.action).toBe("escalate");
    const badClose = await seedLiveWorld();
    const badCloseEv = await buildGateAEvidenceForStep(db, { run: badClose.run, stepRun: badClose.stepRun, stepDef: badClose.steps[0] as never, steps: badClose.steps as never, now: badClose.now });
    const closeRes = await executeGateAVerdict(db, { run: badClose.run, stepRun: badClose.stepRun, steps: badClose.steps as never, stepDef: badClose.steps[0] as never, evidence: badCloseEv, verdict: { action: "close", reason: "bad close", providerId: "t", latencyMs: 0, shadow: false }, attempt: { companyId: badClose.companyId, missionId: badClose.missionId, workflowRunId: badClose.runId, stepRunId: badClose.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0 }, now: badClose.now, pauseStartedAt: badClose.now });
    expect(closeRes.action).toBe("escalate");
  });
});
