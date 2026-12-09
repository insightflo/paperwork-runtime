import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { clearWorkflowAgentApiTestDb } from "./helpers/workflow-agent-api-cleanup.js";
import { enqueueProcessLossRetry, type HeartbeatRetryEnqueueDeps } from "../services/heartbeat-retry-enqueue.js";
import { syncStepRunsFromIssueState } from "../services/workflow/workflow-issue-state-sync.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;

function makeCheckpoint(sessionId: string) {
  return {
    version: 1 as const, adapterType: "pi_local", sessionId,
    sessionParams: { sessionId, cwd: "/tmp" }, displayId: sessionId, cwd: "/tmp",
  };
}

describeEP("CP2-B: post-done retry skip (Bug B1) + completed->running monotonicity (Bug B2)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("cp2-b-retry-monotonic-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => { await clearWorkflowAgentApiTestDb(db); });
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function seedRetryWorld(issueStatus: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const missionId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const prefix = `B${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId, name: "CP2B Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false,
    });
    const [agent] = await db.insert(agents).values({
      id: agentId, companyId, name: "Retry Agent", role: "engineer", status: "active",
      adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning();
    await db.insert(missions).values({
      id: missionId, companyId, ownerAgentId: agentId, title: "CP2B mission", status: "active",
    });
    await db.insert(issues).values({
      id: issueId, companyId, missionId, title: "CP2B issue", status: issueStatus,
      assigneeAgentId: agentId, identifier: `${prefix}-1`,
    });
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId, agentId, issueId, missionId, source: "on_demand", triggerDetail: "manual",
      requestKind: "on_demand", reason: "initial", status: "completed",
    }).returning();
    const [parentRun] = await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, issueId, invocationSource: "on_demand", triggerDetail: "manual",
      status: "failed", errorCode: "adapter_failed", wakeupRequestId: wake!.id,
      startedAt: new Date(Date.now() - 10_000), finishedAt: new Date(Date.now() - 5_000),
      sessionIdAfter: "sess-cp2b", contextSnapshot: { issueId, missionId, taskKey: `mission:${missionId}` },
    }).returning();
    await db.update(agentWakeupRequests).set({ runId: parentRun!.id }).where(eq(agentWakeupRequests.id, wake!.id));
    await db.update(issues).set({ executionRunId: parentRun!.id }).where(eq(issues.id, issueId));
    return { companyId, agent: agent!, issueId, parentRun: parentRun! };
  }

  async function seedQaSyncWorld(opts: { issueStatus: string; stepStatus?: string; completedAt?: Date | null }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const issueId = randomUUID();
    const stepRunId = randomUUID();
    const startedAt = new Date("2026-12-10T05:00:00.000Z");
    const completedAt = opts.completedAt === undefined ? new Date("2026-12-10T05:10:00.000Z") : opts.completedAt;
    const steps: WorkflowStep[] = [
      { id: "qa-check", name: "QA Check", type: "qa", agentId, dependencies: [] },
    ];
    await db.insert(companies).values({
      id: companyId, name: "CP2B QA Co", issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "QA Validator", role: "qa", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId, name: "cp2b-qa-wf", stepsJson: steps,
    });
    await db.insert(workflowRuns).values({
      id: workflowRunId, workflowId, companyId, triggeredBy: "system", status: "running",
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "[QA] Final Check", status: opts.issueStatus,
      assigneeAgentId: agentId, originKind: "workflow_execution", originRunId: workflowRunId,
      startedAt, completedAt: opts.issueStatus === "done" ? completedAt : null,
    });
    const [stepRun] = await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId, stepId: "qa-check", issueId,
      status: opts.stepStatus ?? "completed", executionGeneration: 1,
      startedAt, completedAt, dispatchReadyAt: completedAt,
    }).returning();
    return { companyId, agentId, workflowRunId, issueId, stepRun: stepRun!, steps, startedAt, completedAt };
  }

  it.each([
    ["adapter_failed_transient", "done"],
    ["adapter_failed_transient", "cancelled"],
    ["turn_budget_continuation", "done"],
    ["turn_budget_continuation", "cancelled"],
  ] as const)("Bug B1: skips %s retry when linked issue is %s (returns null, zero wakeups/runs)", async (kind, issueStatus) => {
    const { agent, issueId, parentRun } = await seedRetryWorld(issueStatus);
    const appendRunEvent = vi.fn(async () => undefined);
    const deps: HeartbeatRetryEnqueueDeps = {
      db, resolveSessionBeforeForWakeup: async () => "sess-cp2b", appendRunEvent,
    };

    const retry = await enqueueProcessLossRetry(deps, parentRun, agent, new Date(), {
      kind,
      ...(kind === "turn_budget_continuation" ? { checkpoint: makeCheckpoint("sess-cp2b") } : {}),
    });

    expect(retry).toBeNull();
    expect(appendRunEvent).not.toHaveBeenCalled();
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.issueId, issueId));
    expect(wakes).toHaveLength(1);
    const childRuns = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, parentRun.id));
    expect(childRuns).toHaveLength(0);
  });

  it.each([
    ["adapter_failed_transient", "in_progress"],
    ["adapter_failed_transient", "todo"],
    ["turn_budget_continuation", "in_progress"],
    ["turn_budget_continuation", "todo"],
  ] as const)("Bug B1: still enqueues %s retry when linked issue is %s", async (kind, issueStatus) => {
    const { agent, issueId, parentRun } = await seedRetryWorld(issueStatus);
    const deps: HeartbeatRetryEnqueueDeps = {
      db, resolveSessionBeforeForWakeup: async () => "sess-cp2b", appendRunEvent: async () => undefined,
    };

    const retry = await enqueueProcessLossRetry(deps, parentRun, agent, new Date(), {
      kind,
      ...(kind === "turn_budget_continuation" ? { checkpoint: makeCheckpoint("sess-cp2b") } : {}),
    });

    expect(retry).not.toBeNull();
    expect(retry!.status).toBe("queued");
    expect(retry!.retryOfRunId).toBe(parentRun.id);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.issueId, issueId));
    expect(wakes).toHaveLength(2);
  });

  it("Bug B2(a): preserves completed step when issue is done even if validation verdict lookup yields running", async () => {
    const world = await seedQaSyncWorld({ issueStatus: "done", stepStatus: "completed" });

    const synced = await syncStepRunsFromIssueState(db, [world.stepRun], world.steps);

    expect(synced).toHaveLength(1);
    expect(synced[0]!.status).toBe("completed");
    expect(synced[0]!.completedAt?.toISOString()).toBe(world.completedAt!.toISOString());
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.issueId, world.issueId));
    expect(wakes).toHaveLength(0);
  });

  it("Bug B2(b): still transitions completed -> failed on explicit request_changes verdict", async () => {
    const world = await seedQaSyncWorld({ issueStatus: "done", stepStatus: "completed" });
    const verdictRunId = randomUUID();
    const verdictAt = new Date("2026-12-10T05:12:00.000Z");
    await db.insert(heartbeatRuns).values({
      id: verdictRunId, companyId: world.companyId, agentId: world.agentId, issueId: world.issueId,
      status: "succeeded", startedAt: new Date("2026-12-10T05:11:00.000Z"),
    });
    await db.insert(workflowTransitionEvents).values({
      companyId: world.companyId, workflowRunId: world.workflowRunId, workflowStepRunId: world.stepRun.id,
      issueId: world.issueId, heartbeatRunId: verdictRunId, executionGeneration: 1,
      eventType: "workflow_validation_verdict", layer: "workflow_validation",
      verdict: "request_changes", decision: "request_changes", reason: "workflow_api",
      createdAt: verdictAt, payload: { kind: "workflow_validation_verdict", verdict: "request_changes", executionGeneration: 1 },
    });

    const synced = await syncStepRunsFromIssueState(db, [world.stepRun], world.steps);

    expect(synced).toHaveLength(1);
    expect(synced[0]!.status).toBe("failed");
  });

  it("Bug B2(c): still allows rework transition when issue is reopened to in_progress or todo", async () => {
    const reopenedInProgress = await seedQaSyncWorld({ issueStatus: "in_progress", stepStatus: "completed" });
    const syncedRunning = await syncStepRunsFromIssueState(db, [reopenedInProgress.stepRun], reopenedInProgress.steps);
    expect(syncedRunning[0]!.status).toBe("running");
    expect(syncedRunning[0]!.completedAt).toBeNull();

    const reopenedTodo = await seedQaSyncWorld({ issueStatus: "todo", stepStatus: "completed" });
    const syncedPending = await syncStepRunsFromIssueState(db, [reopenedTodo.stepRun], reopenedTodo.steps);
    expect(syncedPending[0]!.status).toBe("pending");
    expect(syncedPending[0]!.completedAt).toBeNull();
  });
});
