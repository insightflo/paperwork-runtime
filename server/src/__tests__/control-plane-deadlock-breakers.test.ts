import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisionContinuations,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { evaluateRecoveryChannels } from "../services/workflow/run-terminal-recovery-gate.js";
import { missionWorkflowContinuationRemains, type WorkflowContinuationStepRow } from "../services/missions/terminal-mission-workflow-continuation.js";
import { evaluateOwnerHumanCardAdmission } from "../services/missions/owner-human-card-admission-guards.js";
import { createWorkflowRunWithDefinition } from "../services/workflow/workflow-run-create.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping control-plane deadlock breaker tests: ${support.reason ?? "unsupported host"}`);

type TestDb = ReturnType<typeof createDb>;
type GateWorld = {
  companyId: string;
  missionId: string;
  agentId: string;
  sourceIssueId: string;
  unblockIssueId: string;
};

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: TestDb;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("control-plane-deadlocks-");
  db = createDb(temp.connectionString);
}, 60_000);
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

async function seedGateWorld(options: { ageMinutes?: number; unblockStatus?: string } = {}): Promise<GateWorld> {
  const companyId = randomUUID(), missionId = randomUUID(), agentId = randomUUID();
  const sourceIssueId = randomUUID(), unblockIssueId = randomUUID();
  const updatedAt = new Date(Date.now() - (options.ageMinutes ?? 31) * 60_000);
  await db.insert(companies).values({
    id: companyId,
    name: "Deadlock Breaker Co",
    issuePrefix: `CD${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Owner", role: "operator", status: "active",
    adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Deadlock mission", status: "active" });
  await db.insert(issues).values([
    { id: sourceIssueId, companyId, missionId, title: "Blocked source", status: "blocked", originKind: "workflow_execution", assigneeAgentId: agentId },
    {
      id: unblockIssueId, companyId, missionId, title: "Choose recovery", status: options.unblockStatus ?? "blocked",
      originKind: "mission_main_executor_unblock", originId: sourceIssueId, assigneeAgentId: agentId, updatedAt,
    },
  ]);
  return { companyId, missionId, agentId, sourceIssueId, unblockIssueId };
}

function gate(world: GateWorld, includeExceptionHuddle = true) {
  return evaluateRecoveryChannels(db, {
    runId: randomUUID(),
    companyId: world.companyId,
    missionId: world.missionId,
    stepRuns: [{ id: randomUUID(), stepId: "source-step", issueId: world.sourceIssueId, status: "failed", metadata: null }],
    now: new Date(),
    includeExceptionHuddle,
  });
}

function expectGateOpen(result: Awaited<ReturnType<typeof gate>>, unblockIssueId: string) {
  expect(result.kind).toBe("open");
  if (result.kind !== "open") return;
  expect(result.evidence).toEqual([expect.objectContaining({ channel: "unblock_owner_action", targetId: unblockIssueId })]);
}

async function insertDecision(world: GateWorld, resolved: boolean) {
  const id = randomUUID();
  await db.insert(operatorDecisions).values({
    id,
    companyId: world.companyId,
    requestKey: `deadlock-test:${id}`,
    requestHash: randomUUID(),
    status: resolved ? "resolved" : "pending",
    interactionType: "action",
    title: "Human recovery decision",
    sourceType: "test",
    sourceId: "control-plane-deadlock-breakers",
    sourceContext: { missionId: world.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] },
    issueId: world.unblockIssueId,
    definition: {
      options: [], actions: [], selection: null,
      comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
      approvedScope: [], forbiddenScope: [],
    },
    ...(resolved ? {
      result: { actionId: "continue", outcome: "submit" as const, selectedOptionIds: [], comment: null },
      resolvedByUserId: "board", resolvedAt: new Date(),
    } : {}),
  });
  return id;
}

async function protectWithContinuation(world: GateWorld, state: "pending" | "leased") {
  const operatorDecisionId = await insertDecision(world, true);
  await db.insert(operatorDecisionContinuations).values({
    companyId: world.companyId,
    operatorDecisionId,
    issueId: world.unblockIssueId,
    state,
    ...(state === "leased" ? { leaseOwner: "deadlock-test", leaseExpiresAt: new Date(Date.now() + 60_000) } : {}),
  });
}

describeEP("control-plane deadlock breakers", () => {
  it("demotes a stale blocked unblock only for terminal deferral evaluation", async () => {
    const world = await seedGateWorld();
    const result = await gate(world, true);
    expect(result).toEqual({ kind: "clear", staleUnblockIssueIds: [world.unblockIssueId] });
  });

  it("keeps a stale blocked unblock open when a human decision is pending", async () => {
    const world = await seedGateWorld();
    await insertDecision(world, false);
    expectGateOpen(await gate(world), world.unblockIssueId);
  });

  it.each(["pending", "leased"] as const)("keeps a stale blocked unblock open with a %s continuation", async (state) => {
    const world = await seedGateWorld();
    await protectWithContinuation(world, state);
    expectGateOpen(await gate(world), world.unblockIssueId);
  });

  it("keeps fresh, queued, todo, and positive-recovery blocked unblocks open", async () => {
    const fresh = await seedGateWorld({ ageMinutes: 5 });
    expectGateOpen(await gate(fresh), fresh.unblockIssueId);

    const queued = await seedGateWorld();
    await db.insert(agentWakeupRequests).values({
      companyId: queued.companyId, agentId: queued.agentId, issueId: queued.unblockIssueId,
      source: "deadlock-test", status: "queued",
    });
    expectGateOpen(await gate(queued), queued.unblockIssueId);

    const activeHeartbeat = await seedGateWorld();
    await db.insert(heartbeatRuns).values({
      companyId: activeHeartbeat.companyId, agentId: activeHeartbeat.agentId, issueId: activeHeartbeat.unblockIssueId,
      status: "queued", startedAt: new Date(),
    });
    expectGateOpen(await gate(activeHeartbeat), activeHeartbeat.unblockIssueId);

    const todo = await seedGateWorld({ ageMinutes: 40, unblockStatus: "todo" });
    expectGateOpen(await gate(todo), todo.unblockIssueId);

    const positiveRecovery = await seedGateWorld();
    expectGateOpen(await gate(positiveRecovery, false), positiveRecovery.unblockIssueId);
  });

  it("ignores leftover pending steps under terminal runs but preserves valid retries", () => {
    const steps = [{ id: "worker", dependencies: [] }];
    const row = (runStatus: string, metadata?: unknown): WorkflowContinuationStepRow => ({
      run: { id: `run-${runStatus}`, status: runStatus },
      stepRun: { stepId: "worker", status: "pending", metadata },
      definition: { stepsJson: steps },
    });
    for (const status of ["failed", "timed_out", "timed-out", "cancelled", "canceled", "aborted"]) {
      expect(missionWorkflowContinuationRemains([row(status)])).toEqual({ remains: false });
    }
    const retry = {
      workflowRetry: { state: "waiting", retryNumber: 1, maxRetries: 2, nextEligibleAt: new Date(Date.now() + 30_000).toISOString() },
    };
    expect(missionWorkflowContinuationRemains([row("failed", retry)])).toMatchObject({ remains: true, reason: expect.stringContaining("workflow-retry:") });
    expect(missionWorkflowContinuationRemains([row("running")])).toMatchObject({ remains: true, reason: expect.stringContaining("runnable-step:") });
  });

  async function seedRetryAdmission(options: { permanent: boolean; retryCount: number }) {
    const companyId = randomUUID(), ownerId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID(), workflowRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Retry Guidance Co", issuePrefix: `RG${companyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: ownerId, companyId, name: "Main Executor", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: ownerId, title: "Retry guidance mission", status: "active" });
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId, name: "RetryWF",
      stepsJson: [{ id: "collect", type: "tool", toolNames: ["input-validation"], dependencies: [], onFailure: "retry", maxRetries: 5 }],
    });
    await createWorkflowRunWithDefinition(db, { workflowId, companyId, missionId, triggeredBy: "test", metadata: {} }, workflowRunId);
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, workflowRunId));
    const failure = options.permanent
      ? { schemaVersion: 1, code: "input_contract", retryability: "permanent" }
      : { schemaVersion: 1, code: "timeout", retryability: "transient" };
    const [step] = await db.insert(workflowStepRuns).values({
      workflowRunId, stepId: "collect", status: "failed", retryCount: options.retryCount, executionGeneration: 3,
      metadata: { toolResult: { success: false, failure } },
    }).returning({ id: workflowStepRuns.id });
    const stepRunId = step?.id;
    if (!stepRunId) throw new Error("failed to seed step run");
    const attempts = Array.from({ length: options.retryCount }, () => ({ action: "retry" as const, outcome: "failed" as const, cause: "provider timeout" }));
    const evidence = JSON.stringify({
      schemaVersion: 1, exhausted: true, cause: "retry_exhausted", attemptCount: options.retryCount,
      lastFailureCause: "provider timeout remained after bounded retries", attempts,
      target: { workflowRunId, stepRunId, executionGeneration: 3 },
    });
    return { companyId, missionId, ownerId, workflowRunId, stepRunId, evidence };
  }

  it("corrects retryCeiling=0 guidance while preserving the positive retry-ceiling path", async () => {
    const permanent = await seedRetryAdmission({ permanent: true, retryCount: 2 });
    const rejectedZero = await evaluateOwnerHumanCardAdmission(db, {
      companyId: permanent.companyId, missionId: permanent.missionId, decision: "request_input", evidence: permanent.evidence,
      authority: { targetKind: "tool_step", workflowRunId: permanent.workflowRunId, stepRunId: permanent.stepRunId, agentId: permanent.ownerId },
    });
    expect(rejectedZero.accepted).toBe(false);
    if (!rejectedZero.accepted) {
      expect(rejectedZero.guidance).toContain("has not reached its retry ceiling of 0");
      expect(rejectedZero.guidance).toContain("mission_recovery_record");
      expect(rejectedZero.guidance).not.toContain("use the configured deterministic retry path");
    }

    const transient = await seedRetryAdmission({ permanent: false, retryCount: 1 });
    const rejectedPositive = await evaluateOwnerHumanCardAdmission(db, {
      companyId: transient.companyId, missionId: transient.missionId, decision: "request_input", evidence: transient.evidence,
      authority: { targetKind: "tool_step", workflowRunId: transient.workflowRunId, stepRunId: transient.stepRunId, agentId: transient.ownerId },
    });
    expect(rejectedPositive.accepted).toBe(false);
    if (!rejectedPositive.accepted) expect(rejectedPositive.guidance).toContain("use the configured deterministic retry path before asking a human");
  });
});
