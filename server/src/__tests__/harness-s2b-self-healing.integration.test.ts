// HARNESS-S2b: embedded-PG self-healing proof for live recovery-analysis redesign + escalation cards.
import { randomUUID } from "node:crypto";
import { eq, is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, companies, createDb, issues, missions, operatorDecisionContinuations,
  operatorDecisions, recoveryAnalyses, workflowDefinitions, workflowRuns, workflowStepRuns,
  workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { setupWorkflow } from "./helpers/workflow-step-retry-fixtures.js";
import { applyWorkflowStepRetryPass } from "../services/workflow/workflow-step-retry-pass.js";
import {
  createDefaultHarnessG2EscalationHandler, createDefaultHarnessG2RedesignHandler, DEFAULT_G2_REDESIGN_TIMEOUT_MS,
} from "../services/workflow/harness-g2-live-handlers.js";
import type { HarnessG2Options, HarnessG2State } from "../services/workflow/harness-g2-gate.js";
import { extractRetryFailureDetails } from "../services/workflow/retry-metadata.js";
import { buildRecoveryFailureFingerprint } from "../services/recovery/recovery-analyst-collect.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip harness-s2b tests: ${support.reason ?? "unsupported"}`);
const ERROR = "same causal failure";
const CHECKPOINT_KEYS = ["schemaVersion", "companyId", "runId", "stepId", "gate", "verdict", "issuedAt", "expiresAt"].sort();
type StepRunRow = typeof workflowStepRuns.$inferSelect;

function toolResult() { return { success: false, error: ERROR, failure: { schemaVersion: 1, code: "causal_bug", category: "causal_logic", retryability: "permanent" } }; }
function stepDef(stepId: string): WorkflowStep { return { id: stepId, name: stepId, type: "agent", agentId: "", dependencies: [], onFailure: "retry", maxRetries: 3, graphRetryDelaySeconds: 0 } as WorkflowStep; }
function retryMeta(retryNumber: number, maxRetries: number) { return { state: "waiting", retryNumber, maxRetries, nextEligibleAt: new Date().toISOString(), sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: ERROR }; }
function validOption(fingerprint: string, actionType: string, risk: string, executor: string) {
  return {
    optionId: `opt-${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    cause: { summary: "same causal failure repeated", fingerprint, evidenceRefs: ["stepRun:seed"] },
    previousAttempts: [],
    action: { type: actionType, args: {} },
    preconditions: ["same step input remains valid"],
    expectedOutcome: "bounded recovery path is selected",
    risk, executor, needsHuman: false,
    whyThisResolvesCause: "the option is registered and validated by the recovery analyst contract",
    cost: { runs: 1, tokens: 0, externalCalls: 0 },
  };
}

describeEP("harness-s2b self-healing", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("harness-s2b-self-healing-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "S2BCo", status: "active", issuePrefix: "S2B" });
    await db.insert(agents).values({ id: agentId, companyId, name: "owner" });
  }, 60_000);
  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(operatorDecisionContinuations);
    await db.delete(operatorDecisions);
    await db.delete(recoveryAnalyses);
    await db.delete(workflowTransitionEvents);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(missions);
  });
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function readStep(id: string): Promise<StepRunRow> {
    const row = (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, id)))[0];
    if (!row) throw new Error("missing step run");
    return row;
  }
  async function seedHot(input: { mission?: boolean; missionStatus?: string } = {}) {
    const stepId = `s-${randomUUID().slice(0, 8)}`;
    const step = stepDef(stepId);
    const { wfId, runId } = await setupWorkflow(db, companyId, [step]);
    let missionId: string | null = null;
    if (input.mission !== false) {
      missionId = randomUUID();
      await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "S2B mission", status: input.missionStatus ?? "active" });
      await db.update(workflowRuns).set({ missionId }).where(eq(workflowRuns.id, runId));
      await db.update(workflowDefinitions).set({ missionId }).where(eq(workflowDefinitions.id, wfId));
    }
    const result = toolResult();
    const details = extractRetryFailureDetails({ toolResult: result }, ERROR);
    const rows = await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId, status: "failed", retryCount: 1, completedAt: new Date(), lastDispatchAttemptAt: new Date(),
      lastDispatchRequestId: `req-${randomUUID()}`, lastDispatchErrorSummary: ERROR,
      metadata: {
        toolResult: result, workflowRetry: retryMeta(1, 3),
        workflowRetryAttempts: [{ retryNumber: 0, failedAt: new Date().toISOString(), errorSummary: ERROR, ...details }],
      },
    }).returning();
    const row = rows[0];
    if (!row) throw new Error("insert failed");
    return { wfId, runId, stepId, step, row, missionId, details };
  }
  type World = Awaited<ReturnType<typeof seedHot>>;
  async function runPass(world: World, harness?: HarnessG2Options) {
    const stepRun = await readStep(world.row.id);
    return applyWorkflowStepRetryPass({
      db,
      context: { run: { id: world.runId, companyId, status: "running", missionId: world.missionId, workflowId: world.wfId }, steps: [world.step] },
      stepRuns: [stepRun], validationVerdictsByIssueId: new Map(), ...(harness ? { harnessG2: harness } : {}),
    });
  }
  async function markFailed(world: World) {
    const current = await readStep(world.row.id);
    await db.update(workflowStepRuns).set({
      status: "failed", completedAt: new Date(), lastDispatchErrorSummary: ERROR, lastDispatchRequestId: `req-${randomUUID()}`,
      metadata: { ...(current.metadata as Record<string, unknown>), toolResult: toolResult() },
    }).where(eq(workflowStepRuns.id, world.row.id));
  }
  function fingerprintFor(world: World) {
    if (!world.details.failureSignature) throw new Error("missing failure signature");
    return buildRecoveryFailureFingerprint({ stepId: world.stepId, errorCode: "causal_bug", resourceRef: world.details.failureSignature });
  }
  function liveHarness(fingerprint: string, actionType = "retry_source_issue", risk = "low", executor = "system", opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}) {
    let calls = 0;
    const callModel = async () => {
      calls += 1;
      return {
        parsedJson: { options: [validOption(fingerprint, actionType, risk, executor)] }, rawText: "{}", model: "s2b-test-model",
        usage: null, latencyMs: 1, attempts: 1,
      };
    };
    const modelConfig = { baseUrl: "https://llm.example", apiKey: "test-key", model: "s2b-test-model" };
    const analystDeps = { modelConfig, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : { callModel }) };
    const harness: HarnessG2Options = {
      redesignHandler: createDefaultHarnessG2RedesignHandler(db, {
        // Success-path analyses get the production default (15 s), not a 1 s test override,
        // so a slow runner cannot make production-recoverable analyses time out here.
        timeoutMs: opts.timeoutMs ?? DEFAULT_G2_REDESIGN_TIMEOUT_MS,
        analystDeps,
      }),
      escalationHandler: createDefaultHarnessG2EscalationHandler(db),
    };
    return { harness, calls: () => calls };
  }
  const metadataOf = (row: StepRunRow) => row.metadata as Record<string, unknown>;
  const g2Of = (row: StepRunRow) => metadataOf(row).harnessG2 as HarnessG2State;
  async function cards() { return db.select().from(operatorDecisions); }
  async function cardFor(world: World) {
    const found = (await cards()).find((card) => {
      const snapshot = (card.sourceContext as Record<string, unknown>).targetSnapshot as Record<string, unknown> | undefined;
      return snapshot?.stepRunId === world.row.id;
    });
    if (!found) throw new Error("missing escalation card");
    return found;
  }

  it("passes exactly one bounded retry for low/system/policy retry_source_issue", async () => {
    const world = await seedHot();
    const live = liveHarness(fingerprintFor(world));
    await runPass(world, live.harness);
    const row = await readStep(world.row.id);
    expect(row.status).toBe("pending");
    expect(row.retryCount).toBe(2);
    expect(live.calls()).toBe(1);
    expect(g2Of(row)).toMatchObject({ redesignAttempts: 1, status: "redesign_approved", scopedRetryCount: 1 });
    expect(Object.keys(g2Of(row).checkpoint ?? {}).sort()).toEqual(CHECKPOINT_KEYS);
    const analyses = await db.select().from(recoveryAnalyses);
    expect(analyses).toHaveLength(1);
    expect(analyses[0]).toMatchObject({ missionId: world.missionId, workflowRunId: world.runId, status: "completed", shadow: false });
    expect(await cards()).toHaveLength(0);
  }, 30_000);

  it("challenges reassign_owner and modify_execution_input into one audited pending card each", async () => {
    for (const variant of [
      { action: "reassign_owner", risk: "low", executor: "owner" },
      { action: "modify_execution_input", risk: "high", executor: "owner" },
    ]) {
      const world = await seedHot();
      const live = liveHarness(fingerprintFor(world), variant.action, variant.risk, variant.executor);
      await runPass(world, live.harness);
      const row = await readStep(world.row.id);
      expect(row.status).toBe("failed");
      expect(live.calls()).toBe(1);
      expect(g2Of(row).status).toBe("escalated");
      const card = await cardFor(world);
      expect(card).toMatchObject({ status: "pending", sourceType: "workflow_harness_g2_escalation" });
      expect((card.sourceContext as Record<string, unknown>).workflowId).toBe(world.wfId);
      const events = (await db.select().from(workflowTransitionEvents)).filter((event) => event.workflowStepRunId === world.row.id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventType: "harness_g2_escalated", layer: "harness_g2", decision: "escalate" });
    }
  }, 30_000);

  it("uses zero additional LLM calls and creates exactly one card after the bounded redesign fails again", async () => {
    const world = await seedHot();
    const live = liveHarness(fingerprintFor(world));
    await runPass(world, live.harness);
    expect((await readStep(world.row.id)).status).toBe("pending");
    await markFailed(world);
    await runPass(world, live.harness);
    const row = await readStep(world.row.id);
    expect(row.status).toBe("failed");
    expect(live.calls()).toBe(1);
    expect(g2Of(row)).toMatchObject({ redesignAttempts: 1, status: "escalated" });
    expect(await cards()).toHaveLength(1);
    expect((await db.select().from(workflowTransitionEvents)).filter((event) => event.eventType === "harness_g2_escalated")).toHaveLength(1);
  }, 30_000);

  it("fails closed when mission context is absent or the analyst exceeds the bounded timeout", async () => {
    const noMission = await seedHot({ mission: false });
    await runPass(noMission);
    expect((await readStep(noMission.row.id)).status).toBe("failed");
    expect((await cardFor(noMission)).status).toBe("pending");

    const slow = await seedHot();
    const seen: AbortSignal[] = [];
    const hangingFetch: typeof fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal; if (signal) seen.push(signal);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const timed = liveHarness(fingerprintFor(slow), "retry_source_issue", "low", "system", { timeoutMs: 20, fetchImpl: hangingFetch });
    await runPass(slow, timed.harness);
    expect((await readStep(slow.row.id)).status).toBe("failed");
    // The fetch signal's abort timer starts when fetch is called, later than the whole-analysis
    // timer; poll (bounded 2 s) until the first seen signal is actually aborted instead of
    // reading it immediately after the pass (CI run 51515005101 shard 4 read it pre-abort).
    await vi.waitFor(() => {
      if (!seen[0]?.aborted) throw new Error("expected the first fetch signal to be seen and aborted");
    }, { timeout: 2_000, interval: 10 });
    expect(seen[0]?.aborted).toBe(true);
    expect((await cardFor(slow)).status).toBe("pending");
    expect((await db.select().from(recoveryAnalyses)).some((row) => row.workflowRunId === slow.runId)).toBe(true);
  }, 30_000);

  it("survives stale-card sweep without workflowRunStatus while a positive control is cancelled", async () => {
    const world = await seedHot();
    const live = liveHarness(fingerprintFor(world), "reassign_owner", "low", "owner");
    await runPass(world, live.harness);
    const g2Card = await cardFor(world);
    const sourceContext = g2Card.sourceContext as Record<string, unknown>;
    const snapshot = { ...(sourceContext.targetSnapshot as Record<string, unknown>), workflowRunStatus: "running" };
    const control = (await db.insert(operatorDecisions).values({
      companyId, requestKey: `control-${randomUUID()}`, requestHash: randomUUID(), priority: "high", interactionType: "single_select",
      title: "control", description: "control", sourceType: "workflow_harness_g2_control", sourceId: randomUUID(),
      sourceContext: { ...sourceContext, targetSnapshot: snapshot }, definition: g2Card.definition, issueId: null, continuationMode: "none",
    }).returning())[0];
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, world.runId));
    await operatorDecisionWriteService(db).sweepStalePendingCards(new Date());
    const rows = await cards();
    expect(rows.find((row) => row.id === g2Card.id)?.status).toBe("pending");
    expect(rows.find((row) => row.id === control?.id)?.status).toBe("cancelled");
  }, 30_000);

  it("generation-scoped request keys replay within a generation and mint a new card after recovery", async () => {
    const world = await seedHot();
    const handler = createDefaultHarnessG2EscalationHandler(db);
    const generation = world.row.executionGeneration;
    const ctx = {
      companyId, missionId: world.missionId, workflowId: world.wfId, runId: world.runId, stepRunId: world.row.id, stepId: world.stepId,
      issueId: null, executionGeneration: generation, retryCount: 1, streak: 2, failureSignature: world.details.failureSignature ?? null,
      errorCode: "causal_bug", errorSummary: ERROR, nowMs: Date.now(), reason: "g2_generation_test", analysisId: null,
    };
    const first = await handler(ctx);
    expect((await handler(ctx)).decisionId).toBe(first.decisionId);
    expect(await cards()).toHaveLength(1);
    await db.update(operatorDecisions).set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() }).where(eq(operatorDecisions.id, first.decisionId ?? randomUUID()));
    const next = await handler({ ...ctx, executionGeneration: generation + 1 });
    expect(next.decisionId).not.toBe(first.decisionId);
    const keys = (await cards()).map((card) => card.requestKey);
    expect(keys).toHaveLength(2);
    expect(keys.some((key) => key.includes(`:g${generation}:`))).toBe(true);
    expect(keys.some((key) => key.includes(`:g${generation + 1}:`))).toBe(true);
  }, 30_000);

  it("terminal mission rejection exits fail-open with mission_terminal instead of crashing", async () => {
    const world = await seedHot({ missionStatus: "completed" });
    const handler = createDefaultHarnessG2EscalationHandler(db);
    const result = await handler({
      companyId, missionId: world.missionId, workflowId: world.wfId, runId: world.runId, stepRunId: world.row.id, stepId: world.stepId,
      issueId: null, executionGeneration: world.row.executionGeneration, retryCount: world.row.retryCount, streak: 2,
      failureSignature: world.details.failureSignature ?? null, errorCode: "causal_bug", errorSummary: ERROR, nowMs: Date.now(),
      reason: "g2_test_terminal", analysisId: null,
    });
    expect(result).toEqual({ decisionId: null, skippedReason: "mission_terminal" });
    expect(await cards()).toHaveLength(0);
  }, 30_000);
  it("fails closed inside transactions and builds default handlers from redesignRunnerOptions", async () => {
    const world = await seedHot();
    let calls = 0;
    const analystDeps = { modelConfig: { baseUrl: "https://llm.example", apiKey: "test-key", model: "s2b-test-model" }, callModel: async () => { calls += 1; return { parsedJson: { options: [validOption(fingerprintFor(world), "retry_source_issue", "low", "system")] }, rawText: "{}", model: "s2b-test-model", usage: null, latencyMs: 1, attempts: 1 }; } };
    await db.transaction(async (tx) => {
      expect(is(tx, PgTransaction)).toBe(true);
      const redesign = createDefaultHarnessG2RedesignHandler(tx as unknown as Db, { analystDeps });
      const out = await redesign({ companyId, missionId: world.missionId, workflowId: world.wfId, runId: world.runId, stepRunId: world.row.id, stepId: world.stepId, issueId: null, executionGeneration: world.row.executionGeneration, retryCount: 1, streak: 2, failureSignature: world.details.failureSignature ?? null, errorCode: "causal_bug", errorSummary: ERROR, nowMs: Date.now() });
      expect(out.checkpoint).toMatchObject({ verdict: { decision: "challenge", reason: "g2_redesign_skipped_inside_transaction" } });
    });
    expect(calls).toBe(0);
    await runPass(world, { redesignRunnerOptions: { analystDeps } });
    expect(calls).toBe(1);
    expect((await readStep(world.row.id)).status).toBe("pending");
  }, 30_000);
});
