import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentToolGrants,
  createDb,
  issues,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { missionService } from "../services/missions.js";
import {
  completeWorkflowToolStepFromResult,
  setWorkflowToolStepExecutor,
  syncWorkflowRunState,
} from "../services/workflow/dag-engine.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

type TestDb = ReturnType<typeof createDb>;
type Scenario = Awaited<ReturnType<typeof seedToolRecoveryScenario>>;

async function patchWorkflowStep(db: TestDb, scenario: Scenario, patch: Partial<WorkflowStep>) {
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, scenario.workflowRunId));
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run!.workflowId));
  const stepsJson = (definition!.stepsJson as WorkflowStep[]).map((step) =>
    step.id === "collect-us-stockflow" ? { ...step, ...patch } : step);
  await db.update(workflowDefinitions).set({ stepsJson }).where(eq(workflowDefinitions.id, definition!.id));
}

async function stepRun(db: TestDb, scenario: Scenario) {
  return (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scenario.stepRunId)))[0]!;
}

async function countEvents(db: TestDb, scenario: Scenario, eventType: string) {
  const rows = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowStepRunId, scenario.stepRunId),
    eq(workflowTransitionEvents.eventType, eventType),
  ));
  return rows.length;
}

async function selectedRecoveryCard(db: TestDb, scenario: Scenario) {
  const links = await db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowStepRunId, scenario.stepRunId),
    eq(workflowTransitionEvents.eventType, "owner_tool_recovery_target_v1"),
  ));
  expect(links).toHaveLength(1);
  const [card] = await db.select().from(issues).where(eq(issues.id, links[0]!.issueId!));
  expect(card).toBeTruthy();
  return card!;
}

async function setDispatchFailure(db: TestDb, scenario: Scenario) {
  await db.update(workflowStepRuns).set({
    lastDispatchErrorSummary: "socket hang up",
    metadata: { toolInvocation: { toolName: "collect-us-stockflow", args: {}, dispatchError: "socket hang up",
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

describe("P0-13 supervision-path tool-step card gating (isolated Postgres)", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: TestDb;
  const roots: string[] = [];

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("p013-supervision-card-gating-");
    db = createDb(temp.connectionString);
  }, 60_000);

  afterAll(async () => {
    setWorkflowToolStepExecutor(null);
    await db.$client.end({ timeout: 5 });
    await temp.cleanup();
    roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
  });

  it("selects diagnosed recovery cards only after bounded transient retries or immediately for missing grants, without auto-granting", async () => {
    const transient = await seedToolRecoveryScenario({ db, artifactExists: false });
    roots.push(transient.tempRoot);
    await patchWorkflowStep(db, transient, { onFailure: "retry", maxRetries: 9 });
    await setDispatchFailure(db, transient);
    setWorkflowToolStepExecutor(() => Promise.resolve({ accepted: true }));

    await syncWorkflowRunState(db, transient.workflowRunId);
    let current = await stepRun(db, transient);
    expect(current).toMatchObject({ status: "running", retryCount: 1 });
    await failCurrentAttempt(db, transient, current.lastDispatchRequestId!);
    current = await stepRun(db, transient);
    expect(current).toMatchObject({ status: "running", retryCount: 2 });
    await failCurrentAttempt(db, transient, current.lastDispatchRequestId!);
    current = await stepRun(db, transient);
    expect(current).toMatchObject({ status: "failed", retryCount: 2 });
    expect((current.metadata as Record<string, unknown>).workflowRetryExhaustion).toEqual({ attempts: 3, maxRetries: 2 });
    expect(await countEvents(db, transient, "workflow_step_retry_scheduled")).toBe(2);

    const transientSupervision = await missionService(db).runMainExecutorSupervision({
      missionId: transient.missionId,
      staleAfterMinutes: 1,
      now: new Date("2026-07-06T05:00:00.000Z"),
    });
    expect(transientSupervision.findings).toEqual(expect.arrayContaining([
      expect.stringContaining("tool_step_failed_requires_recovery"),
      expect.stringContaining("recovery_issue_created"),
    ]));
    const transientCard = await selectedRecoveryCard(db, transient);
    expect(transientCard.status).toBe("todo");
    expect(transientCard.description).toContain("Local signal hint: timeout");
    expect(transientCard.description).toContain("Diagnosed cause:");
    expect(transientCard.description).toContain("execution or provider timeout");
    expect(transientCard.description).toContain("retryCount: 2");
    expect(transientCard.description).toContain("retryAttemptCount: 3");
    expect(transientCard.description).toContain("socket hang up");
    expect(await countEvents(db, transient, "workflow_step_retry_scheduled")).toBe(2);

    const missingGrant = await seedToolRecoveryScenario({ db, artifactExists: false });
    roots.push(missingGrant.tempRoot);
    await patchWorkflowStep(db, missingGrant, {
      agentName: "Main Executor",
      onFailure: "retry",
      maxRetries: 2,
    } as Partial<WorkflowStep>);
    const grantError = 'Workflow tool "collect-us-stockflow" is not granted to agent "Main Executor".';
    await db.update(workflowStepRuns).set({
      retryCount: 0,
      lastDispatchErrorSummary: grantError,
      metadata: { toolResult: { toolName: "collect-us-stockflow", success: false, error: grantError,
      failure: { schemaVersion: 1, code: "tool_grant_missing", retryability: "permanent" } } },
    }).where(eq(workflowStepRuns.id, missingGrant.stepRunId));

    const grantSupervision = await missionService(db).runMainExecutorSupervision({
      missionId: missingGrant.missionId,
      staleAfterMinutes: 1,
      now: new Date("2026-07-06T05:05:00.000Z"),
    });
    expect(grantSupervision.findings).toEqual(expect.arrayContaining([
      expect.stringContaining("class=tool_grant_missing"),
      expect.stringContaining("recovery_issue_created"),
    ]));
    const grantCard = await selectedRecoveryCard(db, missingGrant);
    expect(grantCard.status).toBe("todo");
    expect(grantCard.description).toContain("tool_grant_missing");
    expect(grantCard.description).toContain("collect-us-stockflow");
    expect(grantCard.description).toContain("Main Executor");
    expect(grantCard.description).toContain("Do not auto-grant");
    expect((await stepRun(db, missingGrant)).retryCount).toBe(0);
    expect(await countEvents(db, missingGrant, "workflow_step_retry_scheduled")).toBe(0);

    expect(await db.select().from(agentToolGrants).where(and(
      eq(agentToolGrants.companyId, transient.companyId),
      eq(agentToolGrants.agentId, transient.ownerAgentId),
    ))).toEqual([]);
    expect(await db.select().from(agentToolGrants).where(and(
      eq(agentToolGrants.companyId, missingGrant.companyId),
      eq(agentToolGrants.agentId, missingGrant.ownerAgentId),
    ))).toEqual([]);
  });
});
