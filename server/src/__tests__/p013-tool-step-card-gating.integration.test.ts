import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentToolGrants,
  createDb,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import {
  completeWorkflowToolStepFromResult,
  setWorkflowToolStepExecutor,
  syncWorkflowRunState,
} from "../services/workflow/dag-engine.js";
import { ensureToolRecoveryCard } from "../services/missions/tool-recovery-card.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

type TestDb = ReturnType<typeof createDb>;
type Scenario = Awaited<ReturnType<typeof seedToolRecoveryScenario>>;
type ScenarioInput = Awaited<ReturnType<typeof loadScenarioInput>>;

async function loadScenarioInput(db: TestDb, scenario: Scenario) {
  const [mission] = await db.select().from(missions).where(eq(missions.id, scenario.missionId));
  const [oversightIssue] = await db.select().from(issues).where(eq(issues.id, scenario.oversightIssueId));
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, scenario.workflowRunId));
  const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scenario.stepRunId));
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run.workflowId));
  const step = (definition.stepsJson as WorkflowStep[]).find((candidate) => candidate.id === stepRun.stepId) ?? null;
  return { mission, oversightIssue, run, stepRun, step, workflowName: definition.name };
}

function createCard(db: TestDb, input: ScenarioInput) {
  return ensureToolRecoveryCard(db, {}, input, async (tx, companyId, data) =>
    (await tx.insert(issues).values({ ...data, companyId }).returning())[0]);
}

async function patchWorkflowStep(db: TestDb, workflowId: string, stepId: string, patch: Partial<WorkflowStep>) {
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, workflowId));
  const stepsJson = (definition.stepsJson as WorkflowStep[]).map((step) =>
    step.id === stepId ? { ...step, ...patch } : step);
  await db.update(workflowDefinitions).set({ stepsJson }).where(eq(workflowDefinitions.id, workflowId));
}

async function getStepRun(db: TestDb, stepRunId: string) {
  return (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId)))[0]!;
}

async function countStepEvents(db: TestDb, scenario: Scenario, eventType: string) {
  const rows = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowRunId, scenario.workflowRunId),
    eq(workflowTransitionEvents.workflowStepRunId, scenario.stepRunId),
    eq(workflowTransitionEvents.eventType, eventType),
  ));
  return rows.length;
}

async function setDispatchFailure(db: TestDb, scenario: Scenario, error: string, toolName = "collect-us-stockflow") {
  await db.update(workflowStepRuns).set({
    lastDispatchErrorSummary: error,
    metadata: { toolInvocation: { toolName, args: {}, dispatchError: error,
      dispatchFailure: { schemaVersion: 1, code: "dispatch_transient", retryability: "transient" } } },
  }).where(eq(workflowStepRuns.id, scenario.stepRunId));
}

async function failCurrentAttempt(db: TestDb, scenario: Scenario, requestId: string) {
  await completeWorkflowToolStepFromResult(db, {
    companyId: scenario.companyId,
    stepRunId: scenario.stepRunId,
    requestId,
    success: false,
    error: "socket hang up",
    failure: { schemaVersion: 1, code: "timeout", retryability: "transient" },
  });
}

async function seedTransientRetryScenario(db: TestDb, roots: string[]) {
  const scenario = await seedToolRecoveryScenario({ db, artifactExists: false });
  roots.push(scenario.tempRoot);
  const input = await loadScenarioInput(db, scenario);
  await patchWorkflowStep(db, input.run.workflowId, input.step!.id, {
    onFailure: "retry",
    maxRetries: 9,
  });
  await setDispatchFailure(db, scenario, "socket hang up");
  setWorkflowToolStepExecutor(() => Promise.resolve({ accepted: true }));
  return scenario;
}

describe("P0-13 tool-step failure card gating (isolated Postgres)", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: TestDb;
  const roots: string[] = [];

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("p013-card-gating-");
    db = createDb(temp.connectionString);
  }, 60_000);

  afterAll(async () => {
    setWorkflowToolStepExecutor(null);
    await db.$client.end({ timeout: 5 });
    await temp.cleanup();
    roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
  });

  it("retries a transient dispatch failure exactly twice across a restart, then escalates with cause and attempts", async () => {
    const scenario = await seedTransientRetryScenario(db, roots);
    const prematureCard = await createCard(db, await loadScenarioInput(db, scenario));
    expect(prematureCard.issue).toBeNull();
    expect(prematureCard.deferredAutoRetry).toBe(true);

    await syncWorkflowRunState(db, scenario.workflowRunId);
    let stepRun = await getStepRun(db, scenario.stepRunId);
    expect(stepRun).toMatchObject({ status: "running", retryCount: 1 });
    const firstRequestId = stepRun.lastDispatchRequestId!;
    expect(await countStepEvents(db, scenario, "workflow_step_retry_scheduled")).toBe(1);

    await failCurrentAttempt(db, scenario, firstRequestId);
    stepRun = await getStepRun(db, scenario.stepRunId);
    expect(stepRun).toMatchObject({ status: "running", retryCount: 2 });
    const secondRequestId = stepRun.lastDispatchRequestId!;
    expect(secondRequestId).not.toBe(firstRequestId);
    expect(await countStepEvents(db, scenario, "workflow_step_retry_scheduled")).toBe(2);

    const restartedDb = createDb(temp.connectionString);
    try {
      expect((await getStepRun(restartedDb, scenario.stepRunId)).retryCount).toBe(2);
      await failCurrentAttempt(restartedDb, scenario, secondRequestId);
      stepRun = await getStepRun(restartedDb, scenario.stepRunId);
      expect(stepRun).toMatchObject({ status: "failed", retryCount: 2 });
      const metadata = stepRun.metadata as Record<string, unknown>;
      expect(metadata.workflowRetry).toBeUndefined();
      expect(metadata.workflowRetryExhaustion).toEqual({ attempts: 3, maxRetries: 2 });
      expect((metadata.workflowRetryAttempts as unknown[]).length).toBe(3);
      expect(await countStepEvents(restartedDb, scenario, "workflow_step_retry_scheduled")).toBe(2);

      const card = await createCard(restartedDb, await loadScenarioInput(restartedDb, scenario));
      expect(card.created).toBe(true);
      expect(card.classification.className).toBe("timeout");
      const description = card.issue!.description ?? "";
      expect(description).toContain("Local signal hint: timeout");
      expect(description).toContain("retryCount: 2");
      expect(description).toContain("retryAttemptCount: 3");
      expect(description).toContain("socket hang up");
    } finally {
      await restartedDb.$client.end({ timeout: 5 });
    }
  });

  it("never auto-grants or retries a missing grant even when retry is configured; one card names tool, agent and step", async () => {
    const scenario = await seedToolRecoveryScenario({ db, artifactExists: false });
    roots.push(scenario.tempRoot);
    const inputBefore = await loadScenarioInput(db, scenario);
    await patchWorkflowStep(db, inputBefore.run.workflowId, inputBefore.step!.id, {
      agentName: "Main Executor",
      onFailure: "retry",
      maxRetries: 2,
    } as Partial<WorkflowStep>);
    const grantError = 'Workflow tool "collect-us-stockflow" is not granted to agent "Main Executor".';
    await db.update(workflowStepRuns).set({
      lastDispatchErrorSummary: grantError,
      metadata: { toolResult: { toolName: "collect-us-stockflow", success: false, error: grantError,
      failure: { schemaVersion: 1, code: "tool_grant_missing", retryability: "permanent" } } },
    }).where(eq(workflowStepRuns.id, scenario.stepRunId));
    setWorkflowToolStepExecutor(() => Promise.resolve({ accepted: true }));

    await syncWorkflowRunState(db, scenario.workflowRunId);
    const stepRun = await getStepRun(db, scenario.stepRunId);
    expect(stepRun).toMatchObject({ status: "failed", retryCount: 0 });
    expect((stepRun.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
    expect(await countStepEvents(db, scenario, "workflow_step_retry_scheduled")).toBe(0);

    const card = await createCard(db, await loadScenarioInput(db, scenario));
    expect(card.created).toBe(true);
    expect(card.classification.className).toBe("tool_grant_missing");
    expect(card.classification.retryPolicy).toBe("owner_human_action_required");
    expect(card.classification.missingToolName).toBe("collect-us-stockflow");
    expect(card.classification.missingAgentName).toBe("Main Executor");
    expect(card.issue!.title).toContain("collect-us-stockflow");
    const description = card.issue!.description ?? "";
    expect(description).toContain("tool_grant_missing");
    expect(description).toContain("Step: collect-us-stockflow");
    expect(description).toContain("collect-us-stockflow");
    expect(description).toContain("Main Executor");
    expect(description).toContain("Do not auto-grant");

    const grants = await db.select().from(agentToolGrants).where(and(
      eq(agentToolGrants.companyId, scenario.companyId),
      eq(agentToolGrants.agentId, scenario.ownerAgentId),
    ));
    expect(grants).toEqual([]);
    await syncWorkflowRunState(db, scenario.workflowRunId);
    expect(await countStepEvents(db, scenario, "workflow_step_retry_scheduled")).toBe(0);
    expect(await countStepEvents(db, scenario, "owner_tool_recovery_target_v1")).toBe(1);
  });

  it("treats an empty-toolNames tool step as unsupported/misconfigured: zero retries and one correctly labeled card", async () => {
    const scenario = await seedToolRecoveryScenario({ db, artifactExists: false });
    roots.push(scenario.tempRoot);
    const inputBefore = await loadScenarioInput(db, scenario);
    await patchWorkflowStep(db, inputBefore.run.workflowId, inputBefore.step!.id, {
      toolNames: [],
      onFailure: "retry",
      maxRetries: 2,
    });
    await setDispatchFailure(db, scenario, "socket hang up");
    setWorkflowToolStepExecutor(() => Promise.resolve({ accepted: true }));

    await syncWorkflowRunState(db, scenario.workflowRunId);
    const stepRun = await getStepRun(db, scenario.stepRunId);
    expect(stepRun).toMatchObject({ status: "failed", retryCount: 0 });
    expect(await countStepEvents(db, scenario, "workflow_step_retry_scheduled")).toBe(0);

    const card = await createCard(db, await loadScenarioInput(db, scenario));
    expect(card.created).toBe(true);
    expect(card.deferredAutoRetry).toBeUndefined();
    expect(card.classification.className).toBe("unsupported_step");
    expect(card.classification.retryPolicy).toBe("do_not_retry_until_config_fixed");
    const description = card.issue!.description ?? "";
    expect(description).toContain("Local signal hint: unsupported_step (unsupported/misconfigured step)");
    expect(description).toContain("not an executable agent/tool step configuration");
    expect(description).toContain("declare at least one executable tool");
    expect(description).not.toContain("recovery_issue_capped");

    await syncWorkflowRunState(db, scenario.workflowRunId);
    expect(await countStepEvents(db, scenario, "workflow_step_retry_scheduled")).toBe(0);
    expect(await countStepEvents(db, scenario, "owner_tool_recovery_target_v1")).toBe(1);
  });

  it("is idempotent after the retry cap: re-running the pass and card producer adds neither retries nor duplicate cards", async () => {
    const scenario = await seedTransientRetryScenario(db, roots);
    await syncWorkflowRunState(db, scenario.workflowRunId);
    let stepRun = await getStepRun(db, scenario.stepRunId);
    await failCurrentAttempt(db, scenario, stepRun.lastDispatchRequestId!);
    stepRun = await getStepRun(db, scenario.stepRunId);
    await failCurrentAttempt(db, scenario, stepRun.lastDispatchRequestId!);
    stepRun = await getStepRun(db, scenario.stepRunId);
    expect(stepRun).toMatchObject({ status: "failed", retryCount: 2 });
    expect(await countStepEvents(db, scenario, "workflow_step_retry_scheduled")).toBe(2);

    const firstCard = await createCard(db, await loadScenarioInput(db, scenario));
    const secondCard = await createCard(db, await loadScenarioInput(db, scenario));
    expect(firstCard.created).toBe(true);
    expect(secondCard.created).toBe(false);
    expect(secondCard.issue?.id).toBe(firstCard.issue!.id);
    expect(await countStepEvents(db, scenario, "owner_tool_recovery_target_v1")).toBe(1);

    await syncWorkflowRunState(db, scenario.workflowRunId);
    await syncWorkflowRunState(db, scenario.workflowRunId);
    stepRun = await getStepRun(db, scenario.stepRunId);
    expect(stepRun).toMatchObject({ status: "failed", retryCount: 2 });
    expect(await countStepEvents(db, scenario, "workflow_step_retry_scheduled")).toBe(2);
    expect(await countStepEvents(db, scenario, "owner_tool_recovery_target_v1")).toBe(1);
  });
});
