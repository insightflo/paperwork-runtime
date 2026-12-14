// HARNESS-S2a: real embedded-PG multi-pass verification of the deterministic g2 gate.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  companies, createDb, issues, workflowDefinitions, workflowRuns, workflowStepRuns,
  workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { setupWorkflow } from "./helpers/workflow-step-retry-fixtures.js";
import { applyWorkflowStepRetryPass } from "../services/workflow/workflow-step-retry-pass.js";
import {
  evaluateHarnessG2Gate, persistHarnessG2Metadata, type HarnessG2AdvisorCheckpoint, type HarnessG2EscalationContext,
  type HarnessG2Options, type HarnessG2RedesignContext, type HarnessG2State,
} from "../services/workflow/harness-g2-gate.js";
import { extractRetryFailureDetails } from "../services/workflow/retry-metadata.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

const support = await getEmbeddedPostgresTestSupport(); const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip harness-s2a tests: ${support.reason ?? "unsupported"}`);
const CHECKPOINT_KEYS = ["schemaVersion", "companyId", "runId", "stepId", "gate", "verdict", "issuedAt", "expiresAt"].sort();
const ERROR = "same causal failure";
type Mode = "pass" | "challenge" | "expired" | "wrongCompany" | "extra" | "throw";
type StepRunRow = typeof workflowStepRuns.$inferSelect;

function toolResult(error = ERROR, code = "causal_bug", category = "causal_logic") {
  return { success: false, error, failure: { schemaVersion: 1, code, category, retryability: "permanent" } };
}
function stepDef(stepId: string, overrides: Record<string, unknown> = {}): WorkflowStep {
  return {
    id: stepId, name: stepId, type: "agent", agentId: "", dependencies: [],
    onFailure: "retry", maxRetries: 2, graphRetryDelaySeconds: 0, ...overrides,
  } as WorkflowStep;
}
function retryMeta(retryNumber: number, maxRetries: number) {
  return {
    state: "waiting", retryNumber, maxRetries, nextEligibleAt: new Date().toISOString(),
    sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: ERROR,
  };
}
function checkpointFor(ctx: HarnessG2RedesignContext, mode: Mode): unknown {
  const base = {
    schemaVersion: 1, companyId: ctx.companyId, runId: ctx.runId, stepId: ctx.stepId, gate: "g2",
    verdict: mode === "challenge" ? { decision: "challenge", reason: "needs changes" } : { decision: "pass" },
    issuedAt: mode === "expired" ? ctx.nowMs - 2_000 : ctx.nowMs - 10,
    expiresAt: mode === "expired" ? ctx.nowMs - 1_000 : ctx.nowMs + 60_000,
  };
  if (mode === "wrongCompany") return { ...base, companyId: randomUUID() };
  if (mode === "extra") return { ...base, forged: true };
  return base;
}
function makeHarness(mode: Mode = "pass") {
  const redesigns: HarnessG2RedesignContext[] = [];
  const escalations: HarnessG2EscalationContext[] = [];
  const options: HarnessG2Options = {
    redesignHandler: async (ctx) => {
      redesigns.push(ctx);
      if (mode === "throw") throw new Error("redesign unavailable");
      return { checkpoint: checkpointFor(ctx, mode), analysisId: `analysis-${redesigns.length}` };
    },
    escalationHandler: async (ctx) => {
      escalations.push(ctx);
      return { decisionId: `decision-${escalations.length}` };
    },
  };
  return { options, redesigns, escalations };
}

describeEP("harness-s2a g2 gate", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("harness-s2a-g2-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "G2Co", status: "active", issuePrefix: "G2" });
  }, 60_000);
  afterEach(async () => {
    await db.delete(workflowTransitionEvents);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
  });
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function readStep(id: string): Promise<StepRunRow> {
    const rows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, id));
    const row = rows[0];
    if (!row) throw new Error("missing step run");
    return row;
  }
  async function seedFailed(input: {
    maxRetries?: number; retryCount?: number; metadata?: Record<string, unknown>; stepOverrides?: Record<string, unknown>; issueId?: string | null;
  } = {}) {
    const stepId = `s-${randomUUID().slice(0, 8)}`;
    const maxRetries = input.maxRetries ?? 2;
    const step = stepDef(stepId, { maxRetries, ...(input.stepOverrides ?? {}) });
    const { wfId, runId } = await setupWorkflow(db, companyId, [step]);
    const rows = await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId, issueId: input.issueId ?? null, status: "failed", retryCount: input.retryCount ?? 0,
      completedAt: new Date(), lastDispatchAttemptAt: new Date(), lastDispatchRequestId: `req-${randomUUID()}`,
      lastDispatchErrorSummary: ERROR, metadata: input.metadata ?? { toolResult: toolResult() },
    }).returning();
    const row = rows[0];
    if (!row) throw new Error("insert failed");
    return { wfId, runId, stepId, step, row, maxRetries };
  }
  type World = Awaited<ReturnType<typeof seedFailed>>;
  async function runPass(world: World, harness?: HarnessG2Options, verdicts = new Map()) {
    const stepRun = await readStep(world.row.id);
    return applyWorkflowStepRetryPass({
      db,
      context: { run: { id: world.runId, companyId, status: "running", workflowId: world.wfId }, steps: [world.step] },
      stepRuns: [stepRun], validationVerdictsByIssueId: verdicts, harnessG2: harness,
    });
  }
  async function markFailed(world: World, input: { error?: string; code?: string; category?: string; generationDelta?: number } = {}) {
    const current = await readStep(world.row.id);
    const error = input.error ?? ERROR;
    const metadata = {
      ...(current.metadata as Record<string, unknown>),
      toolResult: toolResult(error, input.code ?? "causal_bug", input.category ?? "causal_logic"),
    };
    await db.update(workflowStepRuns).set({
      status: "failed", completedAt: new Date(), lastDispatchErrorSummary: error, lastDispatchRequestId: `req-${randomUUID()}`,
      executionGeneration: current.executionGeneration + (input.generationDelta ?? 0), metadata,
    }).where(eq(workflowStepRuns.id, world.row.id));
    return readStep(world.row.id);
  }
  async function seedHot(input: { maxRetries?: number; code?: string; category?: string; stepOverrides?: Record<string, unknown>; issueId?: string | null } = {}) {
    const result = toolResult(ERROR, input.code ?? "causal_bug", input.category ?? "causal_logic");
    const details = extractRetryFailureDetails({ toolResult: result }, ERROR);
    const maxRetries = input.maxRetries ?? 3;
    return seedFailed({
      maxRetries, retryCount: 1, stepOverrides: input.stepOverrides, issueId: input.issueId,
      metadata: {
        toolResult: result, workflowRetry: retryMeta(1, maxRetries),
        workflowRetryAttempts: [{ retryNumber: 0, failedAt: new Date().toISOString(), errorSummary: ERROR, ...details }],
      },
    });
  }
  async function driveRedesign(maxRetries: number) {
    const harness = makeHarness();
    const world = await seedFailed({ maxRetries });
    await runPass(world, harness.options);
    await markFailed(world);
    await runPass(world, harness.options);
    return { world, harness, row: await readStep(world.row.id) };
  }
  const metadataOf = (row: StepRunRow) => row.metadata as Record<string, unknown>;
  const g2Of = (row: StepRunRow) => metadataOf(row).harnessG2 as HarnessG2State;

  it("multi-pass failure flow projects the current failure, allows one redesign, then escalates on exhaustion", async () => {
    const { world, harness } = await driveRedesign(2);
    let row = await readStep(world.row.id);
    expect(row.status).toBe("pending");
    expect(row.retryCount).toBe(2);
    expect(harness.redesigns).toHaveLength(1);
    expect(g2Of(row)).toMatchObject({ redesignAttempts: 1, status: "redesign_approved", scopedRetryCount: 1 });
    expect(Object.keys(g2Of(row).checkpoint ?? {}).sort()).toEqual(CHECKPOINT_KEYS);

    await markFailed(world);
    await runPass(world, harness.options);
    row = await readStep(world.row.id);
    const metadata = metadataOf(row);
    expect(row.status).toBe("failed");
    expect(harness.redesigns).toHaveLength(1);
    expect(harness.escalations).toHaveLength(1);
    expect(g2Of(row)).toMatchObject({ status: "escalated", redesignAttempts: 1, escalationDecisionId: "decision-1" });
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryAttempts).toHaveLength(3);
    expect(metadata.workflowRetryExhaustion).toEqual({ attempts: 3, maxRetries: 2 });
  }, 30_000);

  it("post-redesign failure in the eligible branch escalates without spoofing workflowRetryExhaustion", async () => {
    const { world, harness } = await driveRedesign(3);
    await markFailed(world);
    await runPass(world, harness.options);
    const row = await readStep(world.row.id);
    const metadata = metadataOf(row);
    expect(row.status).toBe("failed");
    expect(row.retryCount).toBe(2);
    expect(harness.redesigns).toHaveLength(1);
    expect(harness.escalations).toHaveLength(1);
    expect(g2Of(row).status).toBe("escalated");
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryExhaustion).toBeUndefined();
  }, 30_000);

  it("scope binding is idempotent and operator recovery with a new generation/signature reopens evaluation", async () => {
    const { world, harness } = await driveRedesign(3);
    await markFailed(world);
    await runPass(world, harness.options);
    await runPass(world, harness.options);
    expect(harness.escalations).toHaveLength(1);
    expect((await readStep(world.row.id)).status).toBe("failed");

    await markFailed(world, { error: "different causal failure", code: "other_bug", generationDelta: 2 });
    await runPass(world, harness.options);
    const recovered = await readStep(world.row.id);
    expect(recovered.status).toBe("pending");
    expect(recovered.retryCount).toBe(3);
    expect(harness.escalations).toHaveLength(1);
  }, 30_000);

  it("persistHarnessG2Metadata refuses a stale metadata snapshot and leaves the row untouched", async () => {
    const world = await seedHot();
    const observed = await readStep(world.row.id);
    const mutated = { ...metadataOf(observed), concurrentMutation: true };
    await db.update(workflowStepRuns).set({ metadata: mutated }).where(eq(workflowStepRuns.id, observed.id));
    const state: HarnessG2State = {
      schemaVersion: 1, redesignAttempts: 1, status: "escalated", failureSignature: "retry.sig.v1:abcdefabcdefabcdefabcd",
      scopedExecutionGeneration: observed.executionGeneration, scopedRetryCount: observed.retryCount, checkpoint: null, updatedAt: new Date().toISOString(),
    };
    const result = await persistHarnessG2Metadata(db, observed, { nextG2State: state, clearPendingRetry: false });
    expect(result.applied).toBe(false);
    expect(metadataOf(await readStep(observed.id))).toEqual(mutated);
  });

  it("rejected checkpoints fail closed, and forged/expired/extra-key documents are stored as null", async () => {
    for (const mode of ["challenge", "expired", "wrongCompany", "extra", "throw"] as const) {
      const harness = makeHarness(mode);
      const world = await seedHot();
      await runPass(world, harness.options);
      const row = await readStep(world.row.id);
      const metadata = metadataOf(row);
      expect(row.status).toBe("failed");
      expect(row.retryCount).toBe(1);
      expect(harness.redesigns).toHaveLength(1);
      expect(harness.escalations).toHaveLength(1);
      expect(g2Of(row).status).toBe("escalated");
      expect(metadata.workflowRetry).toBeUndefined();
      expect(metadata.workflowRetryExhaustion).toBeUndefined();
      if (mode === "challenge") expect(Object.keys(g2Of(row).checkpoint ?? {}).sort()).toEqual(CHECKPOINT_KEYS);
      else expect(g2Of(row).checkpoint).toBeNull();
    }
  }, 30_000);

  it("transient classes/codes, structural gates, QA rework, and child workflow steps are not g2-intervened", async () => {
    for (const input of [
      { category: "timeout" }, { code: "rate_limit" }, { code: "structural_gate_contract_failure" },
    ]) {
      const harness = makeHarness();
      const world = await seedHot(input);
      await runPass(world, harness.options);
      expect(harness.redesigns).toHaveLength(0);
      expect(harness.escalations).toHaveLength(0);
      expect((await readStep(world.row.id)).status).toBe("pending");
    }

    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "QA issue", status: "in_review" });
    const qaHarness = makeHarness();
    const qaWorld = await seedHot({ issueId, stepOverrides: { type: "qa", toolNames: [] } });
    await runPass(qaWorld, qaHarness.options, new Map([[issueId, { verdict: "request_changes", observedAt: new Date() }]]));
    expect(qaHarness.redesigns).toHaveLength(0);
    expect(qaHarness.escalations).toHaveLength(0);
    expect(metadataOf(await readStep(qaWorld.row.id)).workflowRetry).toBeUndefined();

    const childHarness = makeHarness();
    const childWorld = await seedHot({ stepOverrides: { type: "workflow", targetWorkflowId: randomUUID(), toolNames: [] } });
    const before = metadataOf(await readStep(childWorld.row.id));
    await runPass(childWorld, childHarness.options);
    expect(childHarness.redesigns).toHaveLength(0);
    expect(childHarness.escalations).toHaveLength(0);
    expect(metadataOf(await readStep(childWorld.row.id))).toEqual(before);
  }, 30_000);

  it("production default wiring escalates a hot standalone run; explicit handler-less evaluation passes through", async () => {
    const world = await seedHot();
    await runPass(world);
    const row = await readStep(world.row.id);
    expect(row.status).toBe("failed");
    expect(g2Of(row).status).toBe("escalated");
    expect(metadataOf(row).workflowRetry).toBeUndefined();
    const passthrough = await evaluateHarnessG2Gate({ companyId, runId: world.runId, stepRun: row, trigger: "eligible" });
    expect(passthrough).toMatchObject({ action: "allow_retry", reason: "g2_handlers_not_configured" });
  });
});
