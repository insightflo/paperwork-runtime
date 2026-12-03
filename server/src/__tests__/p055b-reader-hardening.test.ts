import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, missions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { loadMissionRuntimeSnapshot } from "../services/missions/mission-runtime-snapshot.js";
import { readMissionCadenceSnapshot } from "../services/mission-oversight-shadow.js";
import { evaluateMissionOversightCadence } from "../services/mission-oversight-cadence.js";
import {
  hasNeverExecutedControlFlowSkipLineage,
  reviveRunnableControlFlowSkippedSteps,
} from "../services/workflow/conditional-skip-revival.js";
import { loadWorkflowExecutionContext } from "../services/workflow/dag-engine.js";
import {
  getDecisionGatePluginMode,
  getEffectiveDecisionGateLiveMode,
} from "../services/workflow/checkpoint-model-flag.js";
import {
  DECISION_GATE_LAYER,
  DECISION_GATE_VERDICT_EVENT_TYPE,
  insertDecisionGateVerdict,
} from "../services/workflow/decision-gate-store.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p055b-reader-");
  db = createDb(embedded.connectionString);
}, 60_000);

afterAll(async () => {
  await db?.$client.end();
  await embedded?.cleanup();
});

beforeEach(() => {
  vi.unstubAllEnvs();
});

async function seedWorld(stepsJson: unknown[] = []) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: "P055b Co", issuePrefix: companyId.replace(/-/g, "").slice(0, 10),
  });
  await db.insert(agents).values({ id: agentId, companyId, name: "p055b-agent" });
  await db.insert(missions).values({ id: missionId, companyId, title: "P055b Mission", status: "active", ownerAgentId: agentId });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "wf", stepsJson });
  await db.insert(workflowRuns).values({
    id: workflowRunId, companyId, missionId, workflowId, status: "running", input: {}, triggeredBy: agentId,
  });
  return { companyId, agentId, missionId, workflowId, workflowRunId };
}

describe("P0-55b Step 1: broad reader hardening", () => {
  it("excludes layer='decision_gate' from loadMissionRuntimeSnapshot even with 210 ledger rows", async () => {
    const w = await seedWorld();
    const stepRunId = randomUUID();
    await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId: w.workflowRunId, stepId: "collect", status: "running",
      executionGeneration: 1, retryCount: 0, iterationIndex: 0,
    });
    const opTime = new Date("2026-12-01T10:00:00Z");
    const opEventId = randomUUID();
    await db.insert(workflowTransitionEvents).values({
      id: opEventId, companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
      workflowStepRunId: stepRunId, executionGeneration: 1, eventType: "workflow_step_status_transition",
      layer: "workflow_sync", fromStatus: "pending", toStatus: "running",
      idempotencyKey: `wf-step-status:${stepRunId}:running:1`, payload: { priorStatus: "pending", transitionVersion: 1 },
      createdAt: opTime,
    });

    const ledgerRows = Array.from({ length: 210 }, (_, idx) => ({
      id: randomUUID(), companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
      workflowStepRunId: stepRunId, executionGeneration: 1, eventType: DECISION_GATE_VERDICT_EVENT_TYPE,
      layer: DECISION_GATE_LAYER, fromStatus: null, toStatus: null, decision: "continue",
      reasonCode: "tier2_verdict", correlationId: "dg.sig.v1:C:0123456789abcdef01234567",
      idempotencyKey: `dg:v1:verdict:C:${stepRunId}:1:${idx}:0`, payload: { idx },
      createdAt: new Date(opTime.getTime() + (idx + 1) * 1000),
    }));
    await db.insert(workflowTransitionEvents).values(ledgerRows);

    const snapshot = await loadMissionRuntimeSnapshot(db, { companyId: w.companyId, missionId: w.missionId });
    expect(snapshot.loop.transitionEvents.some((e) => e.id === opEventId)).toBe(true);
    expect(snapshot.loop.transitionEvents.every((e) => e.layer !== DECISION_GATE_LAYER)).toBe(true);
    expect(snapshot.loop.transitionEvents).toHaveLength(1);
  });

  it("keeps readMissionCadenceSnapshot and cadence fingerprint byte-identical when decision_gate rows are added", async () => {
    const w = await seedWorld([
      { id: "collect", name: "Collect", type: "agent", assigneeAgentId: randomUUID() },
    ]);
    const stepRunId = randomUUID();
    const baseAt = new Date("2026-12-01T11:00:00Z");
    const evalAt = new Date("2026-12-01T11:02:00Z");
    await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId: w.workflowRunId, stepId: "collect", status: "failed",
      executionGeneration: 1, retryCount: 0, iterationIndex: 0, statusTransitionVersion: 1,
    });
    await db.insert(workflowTransitionEvents).values({
      companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
      workflowStepRunId: stepRunId, executionGeneration: 1, eventType: "workflow_step_status_transition",
      layer: "workflow_sync", fromStatus: "running", toStatus: "failed",
      idempotencyKey: `wf-step-status:${stepRunId}:failed:1`, payload: { priorStatus: "running", transitionVersion: 1 },
      createdAt: baseAt,
    });

    const beforeSnap = await readMissionCadenceSnapshot(db, w.companyId, w.missionId, evalAt);
    expect(beforeSnap).not.toBeNull();
    const beforeVerdict = evaluateMissionOversightCadence(beforeSnap!, evalAt);

    await insertDecisionGateVerdict(db, {
      gate: "C", signatureKey: "dg.sig.v1:C:abcdef0123456789abcdef01", evidenceHash: "b".repeat(64),
      attempt: {
        companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
        stepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 0,
      },
      action: "rerun_step", decisionSource: "tier2", providerId: "tier2-test", sharpMode: "shadow",
      createdAt: new Date("2026-12-01T11:01:30Z"),
    });

    const afterSnap = await readMissionCadenceSnapshot(db, w.companyId, w.missionId, evalAt);
    expect(afterSnap).not.toBeNull();
    const afterVerdict = evaluateMissionOversightCadence(afterSnap!, evalAt);

    expect(afterSnap!.events).toEqual(beforeSnap!.events);
    expect(afterVerdict.computedTimestamps.last_event_at).toBe(beforeVerdict.computedTimestamps.last_event_at);
    expect(afterVerdict.inputGeneration.fingerprint).toBe(beforeVerdict.inputGeneration.fingerprint);
  });

  it("ignores layer='decision_gate' during conditional-skip revival while failing closed on extra non-ledger events", async () => {
    const assigneeId = randomUUID();
    const w = await seedWorld([
      { id: "upstream", name: "Upstream", type: "agent", assigneeAgentId: assigneeId },
      { id: "downstream", name: "Downstream", type: "agent", assigneeAgentId: assigneeId, dependencies: ["upstream"] },
    ]);
    const upstreamId = randomUUID();
    const downstreamId = randomUUID();
    await db.insert(workflowStepRuns).values([
      {
        id: upstreamId, workflowRunId: w.workflowRunId, stepId: "upstream", status: "completed",
        executionGeneration: 1, retryCount: 0, iterationIndex: 0, statusTransitionVersion: 1,
        dispatchReadyAt: new Date(),
      },
      {
        id: downstreamId, workflowRunId: w.workflowRunId, stepId: "downstream", status: "skipped",
        executionGeneration: 1, retryCount: 0, iterationIndex: 0, statusTransitionVersion: 1,
        metadata: { controlFlowSkipped: true },
      },
    ]);
    await db.insert(workflowTransitionEvents).values({
      companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
      workflowStepRunId: downstreamId, executionGeneration: 1, eventType: "workflow_step_status_transition",
      layer: "workflow_sync", fromStatus: "pending", toStatus: "skipped",
      idempotencyKey: `wf-step-status:${downstreamId}:skipped:1`,
      payload: { priorStatus: "pending", transitionVersion: 1 },
    });
    await insertDecisionGateVerdict(db, {
      gate: "C", signatureKey: "dg.sig.v1:C:111111111111111111111111", evidenceHash: "c".repeat(64),
      attempt: {
        companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
        stepRunId: downstreamId, executionGeneration: 1, iterationIndex: 0, retryCount: 0,
      },
      action: "continue", decisionSource: "tier2", providerId: "tier2-test", sharpMode: "shadow",
    });

    const [downRow] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, downstreamId));
    const allEvents = await db.select().from(workflowTransitionEvents)
      .where(eq(workflowTransitionEvents.workflowRunId, w.workflowRunId));
    expect(hasNeverExecutedControlFlowSkipLineage(allEvents, downRow!)).toBe(true);

    // Extra non-ledger event must STILL fail closed
    const extraNonLedger = {
      ...allEvents[0]!,
      id: randomUUID(),
      layer: "workflow_sync",
      eventType: "workflow_step_retry_scheduled",
      idempotencyKey: `extra:${downstreamId}`,
    };
    expect(hasNeverExecutedControlFlowSkipLineage([...allEvents, extraNonLedger], downRow!)).toBe(false);

    // Full DB revival succeeds despite attached decision_gate row
    const context = await loadWorkflowExecutionContext(db, w.workflowRunId);
    const stepRuns = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, w.workflowRunId));
    const revived = await reviveRunnableControlFlowSkippedSteps({
      db, context: context!, stepRuns, validationVerdictsByIssueId: new Map(), v1EnforcementEnabled: true,
    });
    expect(revived.proofLost).toBe(false);
    const updatedDown = revived.stepRuns.find((row) => row.id === downstreamId);
    expect(updatedDown?.status).toBe("pending");
  });
});

describe("P0-55b Step 1: live plugin-mode flags & shadow clamp", () => {
  it("defaults off, gates on master canary, rejects invalid values, requires both flags, and clamps on -> shadow", () => {
    const missionA = randomUUID();
    const missionB = randomUUID();

    // Default OFF
    expect(getDecisionGatePluginMode(missionA)).toBe("off");
    expect(getEffectiveDecisionGateLiveMode(missionA)).toBe("off");

    // Master canary OFF forces OFF even if both flags set
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PLUGIN_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    expect(getDecisionGatePluginMode(missionA)).toBe("off");
    expect(getEffectiveDecisionGateLiveMode(missionA)).toBe("off");

    // Enable canary only for missionA
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", missionA);
    expect(getDecisionGatePluginMode(missionA)).toBe("shadow");
    expect(getEffectiveDecisionGateLiveMode(missionA)).toBe("shadow");
    expect(getEffectiveDecisionGateLiveMode(missionB)).toBe("off");

    // Invalid values fail closed to off
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PLUGIN_MODE", "invalid_mode");
    expect(getDecisionGatePluginMode(missionA)).toBe("off");
    expect(getEffectiveDecisionGateLiveMode(missionA)).toBe("off");

    // Single flag shadow (sharp off) keeps live mode off
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PLUGIN_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "off");
    expect(getDecisionGatePluginMode(missionA)).toBe("shadow");
    expect(getEffectiveDecisionGateLiveMode(missionA)).toBe("off");

    // Single flag sharp (plugin off) keeps live mode off
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PLUGIN_MODE", "off");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    expect(getEffectiveDecisionGateLiveMode(missionA)).toBe("off");

    // Both flags "on" still structurally clamps to "shadow" in P0-55b
    vi.stubEnv("PAPERCLIP_DECISION_GATE_PLUGIN_MODE", "on");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "on");
    expect(getDecisionGatePluginMode(missionA)).toBe("on");
    expect(getEffectiveDecisionGateLiveMode(missionA)).toBe("shadow");
  });
});
