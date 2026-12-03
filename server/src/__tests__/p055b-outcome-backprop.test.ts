import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, missions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  DECISION_GATE_EVENT_SCHEMA_VERSION, foldDecisionGateHistory,
  isOutcomeVerificationConsistentWithCheckpoint, type DecisionGateVerdictPayload,
} from "../services/workflow/decision-gate-promotion.js";
import {
  DECISION_GATE_LAYER, DECISION_GATE_OUTCOME_EVENT_TYPE,
  insertDecisionGateOutcome, insertDecisionGateVerdict, loadDecisionGatePromotionState,
} from "../services/workflow/decision-gate-store.js";
import {
  classifyDecisionGateTerminalOutcome,
  reconcilePendingDecisionGateOutcomes,
  recordDecisionGateOutcome,
} from "../services/workflow/decision-gate-outcome-backprop.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p055b-backprop-");
  db = createDb(embedded.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end(); await embedded?.cleanup(); });

const HASH = "a".repeat(64);
const SIG = "dg.sig.v1:C:abcdef0123456789abcdef01";

function mkVerdict(overrides: Partial<DecisionGateVerdictPayload> = {}): DecisionGateVerdictPayload {
  return {
    schemaVersion: DECISION_GATE_EVENT_SCHEMA_VERSION,
    gate: "C",
    signatureKey: SIG,
    evidenceHash: HASH,
    checkpoint: {
      companyId: randomUUID(), missionId: randomUUID(), workflowRunId: randomUUID(),
      stepRunId: randomUUID(), executionGeneration: 1, iterationIndex: 0, retryCount: 0,
    },
    action: "rerun_step",
    actionParamsCanonical: null,
    decisionSource: "tier2",
    providerId: "tier2-test",
    sharpMode: "shadow",
    ...overrides,
  };
}

async function seedStep(opts: { runStatus?: string; stepStatus?: string; gen?: number; retry?: number; metadata?: Record<string, unknown> } = {}) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
  const workflowId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "BP Co", issuePrefix: companyId.replace(/-/g, "").slice(0, 10) });
  await db.insert(agents).values({ id: agentId, companyId, name: "bp-agent" });
  await db.insert(missions).values({ id: missionId, companyId, title: "BP", status: "active", ownerAgentId: agentId });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "wf", stepsJson: [] });
  await db.insert(workflowRuns).values({
    id: workflowRunId, companyId, missionId, workflowId,
    status: opts.runStatus ?? "running", input: {}, triggeredBy: agentId,
  });
  await db.insert(workflowStepRuns).values({
    id: stepRunId, workflowRunId, stepId: "collect", status: opts.stepStatus ?? "failed",
    executionGeneration: opts.gen ?? 1, retryCount: opts.retry ?? 0, iterationIndex: 0,
    metadata: opts.metadata ?? {},
  });
  return { companyId, agentId, missionId, workflowRunId, stepRunId };
}

describe("P0-55b Step 3: pure outcome verification & classifier matrix", () => {
  it("validates exact-attempt verification bounds and rejects mismatches in foldDecisionGateHistory", () => {
    const v = mkVerdict();
    const cp = v.checkpoint;
    expect(isOutcomeVerificationConsistentWithCheckpoint(cp, {
      kind: "exact_attempt_terminal_state", observedStatus: "completed",
      observedExecutionGeneration: 2, observedIterationIndex: 0, observedRetryCount: 1,
    })).toBe(true);
    expect(isOutcomeVerificationConsistentWithCheckpoint(cp, {
      kind: "exact_attempt_terminal_state", observedStatus: "completed",
      observedExecutionGeneration: 3, observedIterationIndex: 0, observedRetryCount: 1,
    })).toBe(false);
    expect(isOutcomeVerificationConsistentWithCheckpoint(cp, {
      kind: "exact_attempt_terminal_state", observedStatus: "completed",
      observedExecutionGeneration: 1, observedIterationIndex: 1, observedRetryCount: 1,
    })).toBe(false);
    expect(isOutcomeVerificationConsistentWithCheckpoint(cp, {
      kind: "exact_attempt_terminal_state", observedStatus: "completed",
      observedExecutionGeneration: 1, observedIterationIndex: 0, observedRetryCount: 2,
    })).toBe(false);

    const vid = randomUUID();
    const folded = foldDecisionGateHistory([
      { id: vid, eventType: "decision_gate_verdict", payload: v },
      {
        id: randomUUID(), eventType: "decision_gate_outcome",
        payload: {
          schemaVersion: DECISION_GATE_EVENT_SCHEMA_VERSION, gate: "C", signatureKey: SIG, verdictEventId: vid,
          checkpoint: cp, action: "rerun_step", decisionSource: "tier2", outcomeClass: "success",
          verification: {
            kind: "exact_attempt_terminal_state", observedStatus: "completed",
            observedExecutionGeneration: 1, observedIterationIndex: 1, observedRetryCount: 1,
          },
        },
      },
    ]);
    expect(folded.invalidCount).toBe(1);
    expect(folded.promotable).toBe(false);
  });

  it("classifies success, isolated infra errors, real failures (ignoring prose), pending, mismatch, and unexecuted", () => {
    const t0 = new Date("2026-12-01T10:00:00Z");
    const t1 = new Date("2026-12-01T10:01:00Z");
    const v = mkVerdict({ action: "rerun_step" });

    // Matching reopen + completed at G+1, R+1 -> success
    expect(classifyDecisionGateTerminalOutcome({
      verdict: v, verdictCreatedAt: t0, run: { status: "running" },
      stepRun: { status: "completed", executionGeneration: 2, iterationIndex: 0, retryCount: 1 },
      reopenEvidence: { action: "rerun_step", at: t1 }, errorCode: null,
    })).toMatchObject({ kind: "settle", outcomeClass: "success" });

    // Matching reopen still running/pending -> pending
    expect(classifyDecisionGateTerminalOutcome({
      verdict: v, verdictCreatedAt: t0, run: { status: "running" },
      stepRun: { status: "running", executionGeneration: 1, iterationIndex: 0, retryCount: 1 },
      reopenEvidence: { action: "rerun_step", at: t1 }, errorCode: null,
    })).toEqual({ kind: "pending" });

    // Matching reopen + failed with isolated machine codes
    const isolatedCases: Array<[string, string]> = [
      ["process_lost", "process_lost"],
      ["shutdown_interrupted", "shutdown_interrupted"],
      ["provider_throttle", "provider_throttle"],
      ["rate_limit", "provider_throttle"],
      ["provider_overloaded", "provider_throttle"],
      ["provider_quota_exhausted", "provider_throttle"],
      ["config_error", "config_error"],
    ];
    for (const [code, expected] of isolatedCases) {
      expect(classifyDecisionGateTerminalOutcome({
        verdict: v, verdictCreatedAt: t0, run: { status: "running" },
        stepRun: { status: "failed", executionGeneration: 1, iterationIndex: 0, retryCount: 1 },
        reopenEvidence: { action: "rerun_step", at: t1 }, errorCode: code,
      })).toMatchObject({ kind: "settle", outcomeClass: "isolated", isolatedReason: expected });
    }

    // Real failure (even if prose-like string mentions process_lost) -> failure
    expect(classifyDecisionGateTerminalOutcome({
      verdict: v, verdictCreatedAt: t0, run: { status: "running" },
      stepRun: { status: "failed", executionGeneration: 1, iterationIndex: 0, retryCount: 1 },
      reopenEvidence: { action: "rerun_step", at: t1 }, errorCode: "step failed due to process_lost in prose",
    })).toMatchObject({ kind: "settle", outcomeClass: "failure" });

    // Shadow action mismatch (Tier-2 chose escalate, operator ran rerun_step)
    expect(classifyDecisionGateTerminalOutcome({
      verdict: mkVerdict({ action: "escalate" }), verdictCreatedAt: t0, run: { status: "running" },
      stepRun: { status: "completed", executionGeneration: 1, iterationIndex: 0, retryCount: 1 },
      reopenEvidence: { action: "rerun_step", at: t1 }, errorCode: null,
    })).toMatchObject({ kind: "settle", outcomeClass: "isolated", isolatedReason: "shadow_action_mismatch" });

    // Cancelled run without reopen -> isolated cancelled
    expect(classifyDecisionGateTerminalOutcome({
      verdict: v, verdictCreatedAt: t0, run: { status: "cancelled" },
      stepRun: { status: "failed", executionGeneration: 1, iterationIndex: 0, retryCount: 0 },
      reopenEvidence: null, errorCode: null,
    })).toMatchObject({ kind: "settle", outcomeClass: "isolated", isolatedReason: "cancelled" });

    // TTL-expired failed run without reopen -> tier2 isolated shadow_unexecuted, sharp -> failure
    expect(classifyDecisionGateTerminalOutcome({
      verdict: v, verdictCreatedAt: t0, run: { status: "failed" },
      stepRun: { status: "failed", executionGeneration: 1, iterationIndex: 0, retryCount: 0 },
      reopenEvidence: null, errorCode: null,
    })).toMatchObject({ kind: "settle", outcomeClass: "isolated", isolatedReason: "shadow_unexecuted" });

    expect(classifyDecisionGateTerminalOutcome({
      verdict: mkVerdict({ decisionSource: "sharp" }), verdictCreatedAt: t0, run: { status: "failed" },
      stepRun: { status: "failed", executionGeneration: 1, iterationIndex: 0, retryCount: 0 },
      reopenEvidence: null, errorCode: null,
    })).toMatchObject({ kind: "settle", outcomeClass: "failure" });
  });
});

describe("P0-55b Step 3: embedded-PG store enforcement, idempotency, savepoint isolation & sweep", () => {
  it("rejects out-of-bounds verification in insertDecisionGateOutcome", async () => {
    const w = await seedStep();
    const attempt = {
      companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
      stepRunId: w.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0,
    };
    const v = await insertDecisionGateVerdict(db, {
      gate: "C", signatureKey: SIG, evidenceHash: HASH, attempt,
      action: "rerun_step", decisionSource: "tier2", providerId: "t2", sharpMode: "shadow",
    });
    for (const bad of [
      { observedExecutionGeneration: 3, observedIterationIndex: 0, observedRetryCount: 0 },
      { observedExecutionGeneration: 0, observedIterationIndex: 0, observedRetryCount: 0 },
      { observedExecutionGeneration: 1, observedIterationIndex: 1, observedRetryCount: 0 },
      { observedExecutionGeneration: 1, observedIterationIndex: 0, observedRetryCount: 2 },
    ]) {
      expect(await insertDecisionGateOutcome(db, {
        companyId: w.companyId, verdictEventId: v.id, outcomeClass: "success",
        verification: { kind: "exact_attempt_terminal_state", observedStatus: "completed", ...bad },
      })).toBeNull();
    }
  });

  it("backprops exact-attempt outcomes idempotently, isolates infra failures, protects outer tx via savepoint, and sweeps", async () => {
    const t0 = new Date("2026-12-01T12:00:00Z");
    const t1 = new Date("2026-12-01T12:01:00Z");
    const w = await seedStep({
      stepStatus: "failed", gen: 1, retry: 1,
      metadata: {
        checkpointReopen: { schemaVersion: 1, action: "rerun_step", at: t1.toISOString() },
        lastErrorNote: "normal prose",
      },
    });
    await db.insert(heartbeatRuns).values({
      companyId: w.companyId, agentId: w.agentId, status: "failed", errorCode: "process_lost",
      workflowStepRunId: w.stepRunId, workflowExecutionGeneration: 1,
    });
    const v = await insertDecisionGateVerdict(db, {
      gate: "C", signatureKey: SIG, evidenceHash: HASH,
      attempt: {
        companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
        stepRunId: w.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0,
      },
      action: "rerun_step", decisionSource: "tier2", providerId: "t2", sharpMode: "shadow", createdAt: t0,
    });

    expect(await recordDecisionGateOutcome(db, { companyId: w.companyId, workflowRunId: w.workflowRunId, stepRunId: w.stepRunId })).toBe(1);
    expect(await recordDecisionGateOutcome(db, { companyId: w.companyId, workflowRunId: w.workflowRunId, stepRunId: w.stepRunId })).toBe(0);

    const state = await loadDecisionGatePromotionState(db, { companyId: w.companyId, signatureKey: SIG });
    expect(state).toMatchObject({ samples: 0, isolatedCount: 1, demoted: false, pendingCount: 0 });

    // Savepoint isolation: a real PG SQL error inside recordDecisionGateOutcome never aborts an outer workflow tx
    await db.transaction(async (tx) => {
      const res = await recordDecisionGateOutcome(tx as unknown as typeof db, {
        companyId: "not-a-uuid", workflowRunId: w.workflowRunId, stepRunId: w.stepRunId,
      });
      expect(res).toBe(0);
      // Outer transaction still executes SQL and commits cleanly (would throw 25P02 without SAVEPOINT)
      await tx.update(workflowRuns).set({ status: "cancelled" }).where(eq(workflowRuns.id, w.workflowRunId));
    });
    const [runAfterTx] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, w.workflowRunId));
    expect(runAfterTx?.status).toBe("cancelled");

    // Reconciler sweep settles a pending verdict on a cancelled run
    const w2 = await seedStep({ runStatus: "cancelled", stepStatus: "failed" });
    await insertDecisionGateVerdict(db, {
      gate: "C", signatureKey: SIG, evidenceHash: HASH,
      attempt: {
        companyId: w2.companyId, missionId: w2.missionId, workflowRunId: w2.workflowRunId,
        stepRunId: w2.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0,
      },
      action: "continue", decisionSource: "tier2", providerId: "t2", sharpMode: "shadow", createdAt: t0,
    });
    expect(await reconcilePendingDecisionGateOutcomes(db)).toBeGreaterThanOrEqual(1);
    const outcomes = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, w2.companyId),
      eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
      eq(workflowTransitionEvents.eventType, DECISION_GATE_OUTCOME_EVENT_TYPE),
    ));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.reasonCode).toBe("cancelled");
    expect(v.id).toBeTruthy();
  });

  it("ignores stale R=0 process_lost heartbeat before reopenEvidence.at so real R=1 failures are not falsely isolated", async () => {
    const t0 = new Date("2026-12-01T13:00:00Z"), t1 = new Date("2026-12-01T13:01:00Z");
    const w = await seedStep({ stepStatus: "failed", gen: 1, retry: 1, metadata: { checkpointReopen: { schemaVersion: 1, action: "rerun_step", at: t1.toISOString() } } });
    await db.insert(heartbeatRuns).values({
      companyId: w.companyId, agentId: w.agentId, status: "failed", errorCode: "process_lost",
      workflowStepRunId: w.stepRunId, workflowExecutionGeneration: 1, createdAt: t0,
    });
    await insertDecisionGateVerdict(db, {
      gate: "C", signatureKey: SIG, evidenceHash: HASH, action: "rerun_step", decisionSource: "tier2", providerId: "t2", sharpMode: "shadow", createdAt: t0,
      attempt: { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId, stepRunId: w.stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0 },
    });
    expect(await recordDecisionGateOutcome(db, { companyId: w.companyId, workflowRunId: w.workflowRunId, stepRunId: w.stepRunId })).toBe(1);
    const [outcome] = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, w.companyId), eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER), eq(workflowTransitionEvents.eventType, DECISION_GATE_OUTCOME_EVENT_TYPE),
    ));
    expect(outcome?.reasonCode).toBe("failure");
    expect(outcome?.payload).toMatchObject({ outcomeClass: "failure" });
    expect((outcome?.payload as Record<string, unknown>)?.isolatedReason).toBeUndefined();
  });
});
