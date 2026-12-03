import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, missions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { continueCheckpointRun, rerunCheckpointStep } from "../services/workflow/checkpoint-coarse-recovery.js";
import { settleDeadlockFailureCascade } from "../services/workflow/failure-cascade-finalization.js";
import { recordWorkflowStepStatusTransition } from "../services/workflow/workflow-sync-source.js";
import { reconcileWorkflow } from "../services/workflow/reconciler.js";
import {
  DECISION_GATE_LAYER,
  DECISION_GATE_OUTCOME_EVENT_TYPE,
  DECISION_GATE_VERDICT_EVENT_TYPE,
  loadDecisionGatePromotionState,
} from "../services/workflow/decision-gate-store.js";
import {
  decisionGateOutcomePayloadSchema,
  decisionGateVerdictPayloadSchema,
} from "../services/workflow/decision-gate-promotion.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p055b-e2e-");
  db = createDb(embedded.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end(); await embedded?.cleanup(); });
beforeEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const okChatResponse = (verdict: Record<string, unknown>) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) }, finish_reason: "stop" }] }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });

async function seedCompanyAndWorkflow() {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID();
  const steps: WorkflowStep[] = [
    { id: "collect", name: "Collect", type: "tool", toolName: "http_fetch" },
    { id: "summarize", name: "Summarize", type: "agent", assigneeAgentId: agentId, dependencies: ["collect"] },
  ];
  await db.insert(companies).values({ id: companyId, name: "E2E Co", issuePrefix: companyId.replace(/-/g, "").slice(0, 10) });
  await db.insert(agents).values({ id: agentId, companyId, name: "e2e-agent" });
  await db.insert(missions).values({ id: missionId, companyId, title: "E2E", status: "active", ownerAgentId: agentId });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "wf", stepsJson: steps });
  return { companyId, agentId, missionId, workflowId, steps };
}

async function seedFailedRun(world: Awaited<ReturnType<typeof seedCompanyAndWorkflow>>, now: Date) {
  const workflowRunId = randomUUID(), failedStepId = randomUUID(), pendingStepId = randomUUID();
  await db.insert(workflowRuns).values({
    id: workflowRunId, companyId: world.companyId, missionId: world.missionId, workflowId: world.workflowId,
    status: "running", input: {}, triggeredBy: world.agentId, startedAt: now,
  });
  await db.insert(workflowStepRuns).values([
    {
      id: failedStepId, workflowRunId, stepId: "collect", status: "failed",
      executionGeneration: 1, retryCount: 0, iterationIndex: 0, statusTransitionVersion: 1, completedAt: now,
      metadata: {
        toolResult: {
          failure: { code: "COLLECT_HTTP_404", category: "collect_source" },
          data: { checks: [{ id: "schema", ok: false }] },
        },
      },
    },
    {
      id: pendingStepId, workflowRunId, stepId: "summarize", status: "pending",
      executionGeneration: 1, retryCount: 0, iterationIndex: 0, statusTransitionVersion: 0,
    },
  ]);
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, workflowRunId));
  const stepRows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, workflowRunId));
  return {
    workflowRunId, failedStepId, pendingStepId, run: run!, stepRows,
    failedStep: stepRows.find((s) => s.id === failedStepId)!,
    pendingStep: stepRows.find((s) => s.id === pendingStepId)!,
  };
}

describe("P0-55b Step 4: live shadow -> backprop -> 5-sample promotion E2E", () => {
  it("runs deadlock deferral -> Gate C shadow -> rerunCheckpointStep -> sync-source backprop -> 5-sample promotion & 6th-run shadow agreement", async () => {
    const world = await seedCompanyAndWorkflow();
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", world.missionId);
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PLUGIN_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL", "https://llm.example.test/v1");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY", "e2e-test-key");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_MODEL", "e2e-model");

    const fetchMock = vi.fn(async () => okChatResponse({ action: "rerun_step", reason: "transient 404" }));
    vi.stubGlobal("fetch", fetchMock);

    let signatureKey = "";
    const now = new Date();

    for (let i = 0; i < 5; i += 1) {
      const seeded = await seedFailedRun(world, now);
      const deferral = await settleDeadlockFailureCascade(db, {
        run: seeded.run, stepsToSkip: [seeded.pendingStep], runSteps: seeded.stepRows,
        boundaryEnabled: true, now, mayFinalize: true,
      });
      expect(deferral?.action).toBe("deferred");

      const reopenAt = new Date(Date.now() + 2_000 + i * 100);
      const rerun = await rerunCheckpointStep(db, {
        companyId: world.companyId, runId: seeded.workflowRunId,
        stepRunId: seeded.failedStepId, stepId: "collect", steps: world.steps, now: reopenAt,
      });
      expect(rerun?.retryCount).toBe(1);

      await db.update(workflowStepRuns)
        .set({ status: "completed", completedAt: reopenAt, statusTransitionVersion: 3 })
        .where(eq(workflowStepRuns.id, seeded.failedStepId));

      await recordWorkflowStepStatusTransition(db, {
        companyId: world.companyId, missionId: world.missionId, workflowRunId: seeded.workflowRunId,
        workflowStepRunId: seeded.failedStepId, fromStatus: "running", toStatus: "completed",
        source: "workflow_sync", transitionVersion: 3,
      });

      if (!signatureKey) {
        const [v] = await db.select().from(workflowTransitionEvents).where(and(
          eq(workflowTransitionEvents.companyId, world.companyId),
          eq(workflowTransitionEvents.workflowRunId, seeded.workflowRunId),
          eq(workflowTransitionEvents.eventType, DECISION_GATE_VERDICT_EVENT_TYPE),
        )).limit(1);
        signatureKey = decisionGateVerdictPayloadSchema.parse(v!.payload).signatureKey;
      }
    }

    const promo = await loadDecisionGatePromotionState(db, { companyId: world.companyId, signatureKey });
    expect(promo).toMatchObject({
      samples: 5, successes: 5, ewma: 1, pendingCount: 0, invalidCount: 0,
      promotable: true, promotedAction: "rerun_step", reasonCode: "promoted",
    });

    // 6th run records shadowSharpCandidate + agreement: true while still running Tier-2 in shadow mode
    const run6 = await seedFailedRun(world, now);
    const deferral6 = await settleDeadlockFailureCascade(db, {
      run: run6.run, stepsToSkip: [run6.pendingStep], runSteps: run6.stepRows,
      boundaryEnabled: true, now, mayFinalize: true,
    });
    expect(deferral6?.action).toBe("deferred");
    expect(fetchMock).toHaveBeenCalledTimes(6);

    const [v6] = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, world.companyId),
      eq(workflowTransitionEvents.workflowRunId, run6.workflowRunId),
      eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
      eq(workflowTransitionEvents.eventType, DECISION_GATE_VERDICT_EVENT_TYPE),
    )).orderBy(desc(workflowTransitionEvents.createdAt)).limit(1);
    const parsedV6 = decisionGateVerdictPayloadSchema.parse(v6!.payload);
    expect(parsedV6.decisionSource).toBe("tier2");
    expect(parsedV6.sharpMode).toBe("shadow");
    expect(parsedV6.shadowSharpCandidate).toMatchObject({ action: "rerun_step", samples: 5, ewma: 1, agreement: true });
  });

  it("settles pending verdicts for cancelled runs and direct-writer continue completions via reconcileWorkflow", async () => {
    const world = await seedCompanyAndWorkflow();
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", world.missionId);
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PLUGIN_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_BASE_URL", "https://llm.example.test/v1");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_API_KEY", "e2e-test-key");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PROVIDER_MODEL", "e2e-model");

    const fetchMock = vi.fn(async () => okChatResponse({ action: "continue", reason: "resume workflow" }));
    vi.stubGlobal("fetch", fetchMock);

    const now = new Date();
    // Run A: deferred -> shadow verdict -> run cancelled (no workflow-sync-source call)
    const runA = await seedFailedRun(world, now);
    await settleDeadlockFailureCascade(db, {
      run: runA.run, stepsToSkip: [runA.pendingStep], runSteps: runA.stepRows,
      boundaryEnabled: true, now, mayFinalize: true,
    });
    await db.update(workflowRuns).set({ status: "cancelled", completedAt: now }).where(eq(workflowRuns.id, runA.workflowRunId));

    // Run B: deferred -> shadow verdict -> continueCheckpointRun -> direct DB completion (bypasses workflow-sync-source)
    const runB = await seedFailedRun(world, now);
    await settleDeadlockFailureCascade(db, {
      run: runB.run, stepsToSkip: [runB.pendingStep], runSteps: runB.stepRows,
      boundaryEnabled: true, now, mayFinalize: true,
    });
    const reopenAt = new Date(Date.now() + 2_000);
    await continueCheckpointRun(db, { companyId: world.companyId, runId: runB.workflowRunId, steps: world.steps, now: reopenAt });
    await db.update(workflowStepRuns)
      .set({ status: "completed", completedAt: reopenAt })
      .where(eq(workflowStepRuns.id, runB.failedStepId));

    const summary = await reconcileWorkflow(db);
    expect(summary.decisionGateOutcomesSettled).toBeGreaterThanOrEqual(2);

    const [outA] = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, world.companyId),
      eq(workflowTransitionEvents.workflowRunId, runA.workflowRunId),
      eq(workflowTransitionEvents.eventType, DECISION_GATE_OUTCOME_EVENT_TYPE),
    )).limit(1);
    expect(decisionGateOutcomePayloadSchema.parse(outA!.payload)).toMatchObject({
      outcomeClass: "isolated", isolatedReason: "cancelled",
    });

    const [outB] = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, world.companyId),
      eq(workflowTransitionEvents.workflowRunId, runB.workflowRunId),
      eq(workflowTransitionEvents.eventType, DECISION_GATE_OUTCOME_EVENT_TYPE),
    )).limit(1);
    expect(decisionGateOutcomePayloadSchema.parse(outB!.payload)).toMatchObject({
      outcomeClass: "success",
      verification: { observedStatus: "completed", observedRetryCount: 1 },
    });
  });
});
