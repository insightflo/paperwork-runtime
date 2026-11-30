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

async function loadScenarioInput(db: ReturnType<typeof createDb>, scenario: Awaited<ReturnType<typeof seedToolRecoveryScenario>>) {
  const [mission] = await db.select().from(missions).where(eq(missions.id, scenario.missionId));
  const [oversightIssue] = await db.select().from(issues).where(eq(issues.id, scenario.oversightIssueId));
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, scenario.workflowRunId));
  const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scenario.stepRunId));
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run.workflowId));
  const step = (definition.stepsJson as WorkflowStep[]).find((candidate) => candidate.id === stepRun.stepId) ?? null;
  return { mission, oversightIssue, run, stepRun, step, workflowName: definition.name };
}

function createCard(db: ReturnType<typeof createDb>, input: Awaited<ReturnType<typeof loadScenarioInput>>) {
  return ensureToolRecoveryCard(db, {}, input, async (tx, companyId, data) =>
    (await tx.insert(issues).values({ ...data, companyId }).returning())[0]);
}

describe("P0-13 tool-step failure card gating (isolated Postgres)", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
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

  it("retries a transient dispatch failure twice, then escalates with cause and attempt evidence", async () => {
    const scenario = await seedToolRecoveryScenario({ db, artifactExists: false });
    roots.push(scenario.tempRoot);
    await db.update(workflowStepRuns).set({
      lastDispatchErrorSummary: "socket hang up",
      metadata: {
        toolInvocation: {
          toolName: "collect-us-stockflow",
          args: {},
          dispatchError: "socket hang up",
        },
      },
    }).where(eq(workflowStepRuns.id, scenario.stepRunId));
    setWorkflowToolStepExecutor(() => Promise.resolve({ accepted: true }));

    const prematureInput = await loadScenarioInput(db, scenario);
    const prematureCard = await createCard(db, prematureInput);
    expect(prematureCard.issue).toBeNull();
    expect(prematureCard.deferredAutoRetry).toBe(true);

    await syncWorkflowRunState(db, scenario.workflowRunId);
    let [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scenario.stepRunId));
    expect(stepRun).toMatchObject({ status: "running", retryCount: 1 });
    const firstRequestId = stepRun.lastDispatchRequestId;
    expect(typeof firstRequestId).toBe("string");

    await completeWorkflowToolStepFromResult(db, {
      companyId: scenario.companyId,
      stepRunId: scenario.stepRunId,
      requestId: firstRequestId!,
      success: false,
      error: "socket hang up",
    });
    [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scenario.stepRunId));
    expect(stepRun).toMatchObject({ status: "running", retryCount: 2 });
    const secondRequestId = stepRun.lastDispatchRequestId;
    expect(secondRequestId).not.toBe(firstRequestId);

    await completeWorkflowToolStepFromResult(db, {
      companyId: scenario.companyId,
      stepRunId: scenario.stepRunId,
      requestId: secondRequestId!,
      success: false,
      error: "socket hang up",
    });
    [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scenario.stepRunId));
    expect(stepRun).toMatchObject({ status: "failed", retryCount: 2 });
    const metadata = stepRun.metadata as Record<string, unknown>;
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryExhaustion).toEqual({ attempts: 3, maxRetries: 2 });
    expect(Array.isArray(metadata.workflowRetryAttempts)).toBe(true);
    expect((metadata.workflowRetryAttempts as unknown[]).length).toBe(3);

    const input = await loadScenarioInput(db, scenario);
    const card = await createCard(db, input);
    expect(card.created).toBe(true);
    expect(card.classification.className).toBe("timeout");
    const description = card.issue!.description ?? "";
    expect(description).toContain("Local signal hint: timeout");
    expect(description).toContain("retryCount: 2");
    expect(description).toContain("retryAttemptCount: 3");
    expect(description).toContain("socket hang up");
  });

  it("never auto-grants or retries a missing grant; the owner action names the exact tool and agent", async () => {
    const scenario = await seedToolRecoveryScenario({ db, artifactExists: false });
    roots.push(scenario.tempRoot);
    const inputBefore = await loadScenarioInput(db, scenario);
    const stepWithAgent = { ...inputBefore.step!, agentName: "Main Executor" };
    const stepsJson = (await db.select().from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, inputBefore.run.workflowId)))[0].stepsJson as WorkflowStep[];
    await db.update(workflowDefinitions).set({
      stepsJson: stepsJson.map((step) => step.id === stepWithAgent.id ? stepWithAgent : step),
    }).where(eq(workflowDefinitions.id, inputBefore.run.workflowId));
    await db.update(workflowStepRuns).set({
      lastDispatchErrorSummary: 'Workflow tool "collect-us-stockflow" is not granted to agent "Main Executor".',
      metadata: {
        toolResult: {
          toolName: "collect-us-stockflow",
          success: false,
          error: 'Workflow tool "collect-us-stockflow" is not granted to agent "Main Executor".',
        },
      },
    }).where(eq(workflowStepRuns.id, scenario.stepRunId));
    setWorkflowToolStepExecutor(() => Promise.resolve({ accepted: true }));

    await syncWorkflowRunState(db, scenario.workflowRunId);
    const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scenario.stepRunId));
    expect(stepRun).toMatchObject({ status: "failed", retryCount: 0 });
    expect((stepRun.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();

    const input = await loadScenarioInput(db, scenario);
    const card = await createCard(db, input);
    expect(card.created).toBe(true);
    expect(card.classification.className).toBe("tool_grant_missing");
    expect(card.classification.retryPolicy).toBe("owner_human_action_required");
    expect(card.classification.missingToolName).toBe("collect-us-stockflow");
    expect(card.classification.missingAgentName).toBe("Main Executor");
    const description = card.issue!.description ?? "";
    expect(description).toContain("tool_grant_missing");
    expect(description).toContain("collect-us-stockflow");
    expect(description).toContain("Main Executor");
    expect(description).toContain("Do not auto-grant");

    const grants = await db.select().from(agentToolGrants).where(and(
      eq(agentToolGrants.companyId, scenario.companyId),
      eq(agentToolGrants.agentId, scenario.ownerAgentId),
    ));
    expect(grants).toEqual([]);
  });
});
