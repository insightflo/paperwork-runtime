import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  agents, approvals, companies, createDb, missions, toolDefinitions, workflowDefinitions,
  workflowRecoveryAuthorities, workflowRuns, workflowStepRuns, workflowTerminalDecisions,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureExecutionDefinition, type TransactionDb } from "../services/workflow/execution-definition.js";
import { resumeSkippedDownstream } from "../services/workflow/skipped-downstream-resume.js";

const describeEmbeddedPostgres = describe;
type Db = ReturnType<typeof createDb>;
type Seed = Awaited<ReturnType<typeof seedScenario>>;

function transition(input: {
  companyId: string; missionId: string; runId: string; stepRunId: string;
  fromStatus: string; toStatus: string; version: number; createdAt: Date;
}) {
  return {
    companyId: input.companyId,
    missionId: input.missionId,
    workflowRunId: input.runId,
    workflowStepRunId: input.stepRunId,
    eventType: "workflow_step_status_transition",
    layer: "workflow_sync",
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    reasonCode: "workflow_sync",
    idempotencyKey: `wf-step-status:${input.stepRunId}:${input.toStatus}:${input.version}`,
    payload: { source: "workflow_sync", priorStatus: input.fromStatus, transitionVersion: input.version },
    createdAt: input.createdAt,
  };
}

async function seedScenario(db: Db, input: { edgeWhen?: "success" | "failure"; policyCause?: string } = {}) {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const missionId = randomUUID();
  const workflowId = randomUUID();
  const runId = randomUUID();
  const upstreamStepRunId = randomUUID();
  const downstreamIds = Array.from({ length: 5 }, () => randomUUID());
  const edgeWhen = input.edgeWhen ?? "success";
  await db.insert(companies).values({
    id: companyId,
    name: "Skipped downstream resume company",
    issuePrefix: `SD${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: ownerAgentId, companyId, name: "Mission owner", role: "operator", status: "active",
    adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({
    id: missionId, companyId, ownerAgentId, title: "Skipped downstream mission", status: "active",
  });
  await db.insert(toolDefinitions).values({
    companyId, name: "produce-tool", adapterType: "builtin", adapterConfig: { command: "node -e 1" },
  });
  const downstreamSteps = downstreamIds.map((_, index) => index === 0
    ? {
      id: "downstream-1", name: "Downstream 1", type: "agent", agentId: ownerAgentId,
      dependencies: [], conditionalDependencies: [{ stepId: "produce", when: edgeWhen }],
    }
    : {
      id: `downstream-${index + 1}`, name: `Downstream ${index + 1}`, type: "agent",
      agentId: ownerAgentId, dependencies: [`downstream-${index}`],
    });
  await db.insert(workflowDefinitions).values({
    id: workflowId,
    companyId,
    name: "Late upstream success fixture",
    stepsJson: [
      { id: "produce", name: "Produce", type: "tool", dependencies: [], toolNames: ["produce-tool"] },
      ...downstreamSteps,
    ],
  });
  await db.insert(workflowRuns).values({
    id: runId, workflowId, companyId, missionId, triggeredBy: "test", status: "pending",
    startedAt: null, completedAt: null, metadata: { executionDefinitionVersion: 1 },
  });
  await db.transaction((tx) => captureExecutionDefinition(tx as unknown as TransactionDb, runId));
  await db.update(workflowRuns).set({
    status: "failed", startedAt: new Date("2026-07-06T04:52:47.000Z"),
    completedAt: new Date("2026-07-06T04:56:23.000Z"), dispatchAuthorityVersion: 0,
  }).where(eq(workflowRuns.id, runId));
  const decisionId = randomUUID();
  await db.insert(workflowTerminalDecisions).values({
    id: decisionId, companyId, workflowRunId: runId, decidedAuthorityVersion: 0,
    decision: "failed", policyCause: input.policyCause ?? "outcome_convergence",
    discoveryPath: "engine_recompute", origin: "dag_engine",
    createdAt: new Date("2026-07-06T04:56:23.000Z"),
  });
  const dispatchRequestId = "dispatch-produce-1";
  await db.insert(workflowStepRuns).values({
    id: upstreamStepRunId, workflowRunId: runId, stepId: "produce", issueId: null,
    status: "completed", statusTransitionVersion: 3, executionGeneration: 1,
    startedAt: new Date("2026-07-06T04:52:47.000Z"), completedAt: new Date("2026-07-06T05:01:00.000Z"),
    dispatchReadyAt: new Date("2026-07-06T05:01:00.000Z"), lastDispatchRequestId: dispatchRequestId,
    lastDispatchAttemptAt: new Date("2026-07-06T04:52:47.000Z"),
    lastDispatchAcceptedAt: new Date("2026-07-06T04:52:48.000Z"),
    metadata: { toolResult: { toolName: "produce-tool", success: true, requestId: dispatchRequestId, completedAt: "2026-07-06T05:01:00.000Z" } },
  });
  const downstreamStepIds = downstreamSteps.map((step) => step.id);
  await db.insert(workflowStepRuns).values(downstreamIds.map((id, index) => ({
    id, workflowRunId: runId, stepId: downstreamStepIds[index]!, issueId: null,
    status: "skipped", statusTransitionVersion: 1, executionGeneration: 1,
    completedAt: new Date("2026-07-06T04:56:20.000Z"),
    dispatchReadyAt: new Date("2026-07-06T04:56:20.000Z"),
    metadata: { controlFlowSkipped: true },
  })));
  const base = new Date("2026-07-06T04:55:00.000Z").getTime();
  const at = (seconds: number) => new Date(base + seconds * 1000);
  await db.insert(workflowTransitionEvents).values([
    transition({ companyId, missionId, runId, stepRunId: upstreamStepRunId, fromStatus: "running", toStatus: "failed", version: 2, createdAt: at(0) }),
    ...downstreamIds.map((stepRunId, index) => transition({
      companyId, missionId, runId, stepRunId, fromStatus: "pending", toStatus: "skipped", version: 1, createdAt: at(10 + index),
    })),
    transition({ companyId, missionId, runId, stepRunId: upstreamStepRunId, fromStatus: "failed", toStatus: "completed", version: 3, createdAt: at(300) }),
  ]);
  return { companyId, ownerAgentId, missionId, runId, upstreamStepRunId, downstreamIds, downstreamStepIds, decisionId, dispatchRequestId };
}

function resumeInput(seed: Seed, overrides: Record<string, unknown> = {}) {
  return {
    companyId: seed.companyId,
    missionId: seed.missionId,
    runId: seed.runId,
    upstreamStepRunId: seed.upstreamStepRunId,
    terminalDecisionId: seed.decisionId,
    expectedAuthorityVersion: 0,
    expectedExecutionGeneration: 1,
    expectedDispatchRequestId: seed.dispatchRequestId,
    requestReference: `test-owner-resume:${seed.runId}`,
    requestedBy: "mission_owner_execute",
    ownerAgentId: seed.ownerAgentId,
    now: new Date("2026-07-06T05:02:00.000Z"),
    ...overrides,
  };
}

describeEmbeddedPostgres("explicit skipped downstream resume", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("p018-resume-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => {
    if (db) await db.$client.end({ timeout: 5 });
    await temp?.cleanup();
  });

  it("resumes a failed run once and releases five never-executed dependents in DAG order", async () => {
    const seed = await seedScenario(db);
    const before = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, seed.runId));
    const producerBefore = before.find((row) => row.id === seed.upstreamStepRunId)!;

    const result = await resumeSkippedDownstream(db, resumeInput(seed));

    expect(result).toMatchObject({ kind: "resumed", revivedStepRunIds: seed.downstreamIds });
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, seed.runId));
    expect(run).toMatchObject({ status: "running", dispatchAuthorityVersion: 1, completedAt: null });
    const rows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, seed.runId));
    const producer = rows.find((row) => row.id === seed.upstreamStepRunId)!;
    expect(producer).toMatchObject({
      status: "completed", executionGeneration: 2, statusTransitionVersion: producerBefore.statusTransitionVersion,
      startedAt: producerBefore.startedAt, completedAt: producerBefore.completedAt,
      lastDispatchRequestId: seed.dispatchRequestId,
    });
    expect(producer.metadata).not.toHaveProperty("ownerToolRetry");
    for (const [index, id] of seed.downstreamIds.entries()) {
      const row = rows.find((candidate) => candidate.id === id)!;
      expect(row, `downstream ${index + 1}`).toMatchObject({
        stepId: seed.downstreamStepIds[index], status: "pending", executionGeneration: 2,
        startedAt: null, completedAt: null, lastDispatchAttemptAt: null, lastDispatchAcceptedAt: null,
        lastDispatchRequestId: null, dispatchOwnerWakeupRequestId: null, dispatchOwnerHeartbeatRunId: null,
      });
      expect(row.metadata).toMatchObject({ controlFlowSkipped: false });
    }
    const authorities = await db.select().from(workflowRecoveryAuthorities)
      .where(eq(workflowRecoveryAuthorities.workflowRunId, seed.runId));
    expect(authorities).toHaveLength(1);
    expect(authorities[0]).toMatchObject({
      recoveryKind: "manual_resume", requestReference: `test-owner-resume:${seed.runId}`,
      targetAuthorityVersion: 0, resultingAuthorityVersion: 1, status: "consumed",
    });
    const audits = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowRunId, seed.runId),
      eq(workflowTransitionEvents.eventType, "workflow_owner_skipped_downstream_resume"),
    ));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.payload).toMatchObject({
      upstreamStepRunId: seed.upstreamStepRunId,
      revivedStepRunIds: seed.downstreamIds,
      producerRetryBudgetConsumed: false,
    });
    expect(String(audits[0]!.payload.noProducerRetryBudgetReason)).toContain("never executed");
  });

  it("returns the stored receipt on replay without a second authority bump or rewrite", async () => {
    const seed = await seedScenario(db);
    const first = await resumeSkippedDownstream(db, resumeInput(seed));
    expect(first.kind).toBe("resumed");
    const afterFirst = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, seed.runId));

    const replay = await resumeSkippedDownstream(db, resumeInput(seed));

    expect(replay).toMatchObject({ kind: "already_consumed" });
    if (first.kind === "resumed" && replay.kind === "already_consumed") {
      expect(replay.authority.id).toBe(first.authority.id);
    }
    expect(await db.select().from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.workflowRunId, seed.runId))).toHaveLength(1);
    expect(await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, seed.runId))).toEqual(afterFirst);
    expect(await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowRunId, seed.runId),
      eq(workflowTransitionEvents.eventType, "workflow_owner_skipped_downstream_resume"),
    ))).toHaveLength(1);
  });


  it.each([
    { name: "false branch", seedOptions: { edgeWhen: "failure" as const }, expected: "no_releasable_downstream" },
    { name: "missing lineage", expected: "never_executed_proof_missing",
      mutate: async (seed: Seed) => { await db.delete(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.workflowStepRunId, seed.downstreamIds[0]!), eq(workflowTransitionEvents.toStatus, "skipped"))); } },
    { name: "launched row", expected: "never_executed_proof_missing",
      mutate: async (seed: Seed) => { await db.update(workflowStepRuns).set({ lastDispatchAttemptAt: new Date() })
        .where(eq(workflowStepRuns.id, seed.downstreamIds[0]!)); } },
    { name: "wrong authority version", expected: "stale_authority_version", inputOverrides: { expectedAuthorityVersion: 99 } },
    { name: "cancelled run", expected: "cancelled_run",
      mutate: async (seed: Seed) => { await db.update(workflowRuns).set({ status: "cancelled" }).where(eq(workflowRuns.id, seed.runId)); } },
    { name: "hard stop", seedOptions: { policyCause: "budget_hard_stop" }, expected: "hard_stop_veto" },
    { name: "superseded run", expected: "replaced_run", mutate: async (seed: Seed) => {
      const approvalId = randomUUID(); const replacementRunId = randomUUID();
      const [ownerEvent] = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
        .where(eq(workflowTransitionEvents.workflowRunId, seed.runId)).limit(1);
      await db.insert(approvals).values({ id: approvalId, companyId: seed.companyId, type: "workflow_replacement", status: "approved", payload: {} });
      await db.insert(workflowRuns).values({ id: replacementRunId, workflowId: (await db.select().from(workflowRuns).where(eq(workflowRuns.id, seed.runId)))[0]!.workflowId,
        companyId: seed.companyId, missionId: seed.missionId, triggeredBy: "replacement", status: "pending" });
      await db.insert(workflowRecoveryAuthorities).values({ companyId: seed.companyId, workflowRunId: seed.runId,
        targetAuthorityVersion: 0, targetDecisionId: seed.decisionId, recoveryKind: "replacement_from_start_v1",
        requestReference: "supersede", requestedBy: "board", ownerDecisionEventId: ownerEvent!.id, operatorApprovalId: approvalId,
        replacementRunId, requestHash: "hash", replacementContract: {}, resultingAuthorityVersion: 0 });
    } },
  ])("refuses $name without authority consumption or rewrites", async (variant) => {
    const seed = await seedScenario(db, variant.seedOptions ?? {});
    if (variant.mutate) await variant.mutate(seed);
    const result = await resumeSkippedDownstream(db, resumeInput(seed, variant.inputOverrides ?? {}));
    expect(result).toEqual({ kind: "refused", reasonCode: variant.expected });
    expect(await db.select().from(workflowRecoveryAuthorities).where(and(
      eq(workflowRecoveryAuthorities.workflowRunId, seed.runId), eq(workflowRecoveryAuthorities.recoveryKind, "manual_resume")))).toHaveLength(0);
    const rows = await db.select().from(workflowStepRuns).where(inArray(workflowStepRuns.id, seed.downstreamIds));
    expect(rows.filter((row) => row.status === "skipped")).toHaveLength(5);
    expect(rows.filter((row) => row.executionGeneration !== 1)).toHaveLength(0);
  });

  it("serializes parallel owner applies so exactly one authority is consumed", async () => {
    const seed = await seedScenario(db);
    const results = await Promise.allSettled([
      resumeSkippedDownstream(db, resumeInput(seed)),
      resumeSkippedDownstream(db, resumeInput(seed)),
    ]);
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    const kinds = results.map((result) => result.status === "fulfilled" ? result.value.kind : "rejected");
    expect(kinds.filter((kind) => kind === "resumed")).toHaveLength(1);
    expect(kinds.filter((kind) => kind === "already_consumed")).toHaveLength(1);
    expect(await db.select().from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.workflowRunId, seed.runId))).toHaveLength(1);
    const pending = await db.select({ id: workflowStepRuns.id }).from(workflowStepRuns)
      .where(and(eq(workflowStepRuns.workflowRunId, seed.runId), inArray(workflowStepRuns.id, seed.downstreamIds), eq(workflowStepRuns.status, "pending")));
    expect(pending).toHaveLength(5);
  });
});
