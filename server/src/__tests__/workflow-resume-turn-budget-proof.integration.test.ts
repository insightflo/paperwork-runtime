import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, instanceSettings, issues,
  issueWorkProducts, missions, workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const executeSpy = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: executeSpy }),
  runningProcesses: new Map(),
}));

import { DEFERRED_WAKE_CONTEXT_KEY, heartbeatService } from "../services/heartbeat.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
import { claimHeartbeatWithRecoveryGuard } from "../services/heartbeat-recovery-guard.js";
import { readWorkflowAttemptProof } from "../services/heartbeat-finalization/workflow-attempt-proof.js";
import { retryWorkflowIdentity } from "../services/heartbeat-finalization/producer-identity.js";
import { handleTurnBudgetFailureRetry } from "../services/heartbeat-turn-budget-retry.js";
import { promoteDeferredWakeupRequest, type HeartbeatFollowupPromotionDeps } from "../services/heartbeat-followup-promotion.js";
import { handleDelegatedArtifactHandback } from "../services/delegated-artifact-handback.js";
import { wakeExistingWorkflowStepIssue } from "../services/workflow/workflow-step-wake.js";
import { reconcileRunnableWorkflowStepWakeups } from "../services/workflow/runnable-step-wakeups-reconciler.js";
import { canonicalServerWorkflowResumeWake } from "../services/workflow/step-checkpoint-identity.js";
import { producerAttempt } from "../services/work-products/producer-attempt.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
const tempDirs: string[] = [];
const CANON = {
  source: "assignment", triggerDetail: "system", reason: "workflow_step_runnable",
  requestKind: "workflow_resume", requestedByActorType: "system",
} as const;
const promotionDeps: HeartbeatFollowupPromotionDeps = {
  deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
  issueRunStartStatuses: ["todo", "in_progress", "in_review", "blocked"],
  enrichWakeContextSnapshot: ({ contextSnapshot }) => ({
    contextSnapshot, issueIdFromPayload: null, commentIdFromPayload: null, taskKey: null, wakeCommentId: null,
  }),
  resolveSessionBeforeForWakeup: async () => null,
};

async function writeCheckpointFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "p058-wake-proof-"));
  tempDirs.push(dir);
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, `${JSON.stringify({ type: "session", id: "s1" })}\n${JSON.stringify({ type: "message", id: "m0", role: "user" })}\n`, "utf8");
  return {
    file,
    checkpoint: {
      version: 1 as const, adapterType: "pi_local", sessionId: file,
      sessionParams: { sessionId: file, cwd: dir }, displayId: file, cwd: dir,
    },
  };
}

async function seedCase(opts: { retryCount?: number; generation?: number; issueStatus?: string; stepStatus?: string; runStartedAt?: Date } = {}) {
  const [company] = await db.insert(companies).values({ name: `p058-${randomUUID().slice(0, 6)}`, issuePrefix: `P${randomUUID().slice(0, 5)}` }).returning();
  const [agent] = await db.insert(agents).values({
    companyId: company.id, name: "writer", status: "active", role: "engineer",
    adapterType: "pi_local", adapterConfig: { cwd: os.tmpdir() }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
  }).returning();
  const [mission] = await db.insert(missions).values({ companyId: company.id, ownerAgentId: agent.id, title: "m", status: "active" }).returning();
  const step: WorkflowStep = { id: "action-4", name: "Action 4", type: "agent", agentId: agent.id, dependencies: [] };
  const [definition] = await db.insert(workflowDefinitions).values({
    companyId: company.id, name: "dynamic-plan", executionMode: "dynamic_owner_plan", stepsJson: [step],
  }).returning();
  const [run] = await db.insert(workflowRuns).values({
    companyId: company.id, workflowId: definition.id, missionId: mission.id,
    status: "running", triggeredBy: "test", startedAt: opts.runStartedAt ?? new Date(), metadata: {},
  }).returning();
  const [issue] = await db.insert(issues).values({
    companyId: company.id, missionId: mission.id, identifier: `P-${randomUUID().slice(0, 6)}`, title: "Action 4",
    status: opts.issueStatus ?? "todo", priority: "medium", assigneeAgentId: agent.id,
    createdByAgentId: agent.id, originKind: "workflow_execution", originRunId: run.id,
  }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({
    workflowRunId: run.id, stepId: step.id, issueId: issue.id, status: opts.stepStatus ?? "pending",
    retryCount: opts.retryCount ?? 1, executionGeneration: opts.generation ?? 3, iterationIndex: 0, metadata: {},
  }).returning();
  return { company, agent, mission, definition, run, issue, stepRun, step };
}

type CaseFixture = Awaited<ReturnType<typeof seedCase>>;
const retryDeps = () => ({ db, resolveSessionBeforeForWakeup: async () => null, appendRunEvent: async () => undefined });

async function admitRun(f: CaseFixture, patch: Partial<typeof agentWakeupRequests.$inferInsert> = {}) {
  const [wake] = await insertWorkflowWakeRequest(db, {
    companyId: f.company.id, agentId: f.agent.id, issueId: f.issue.id, missionId: f.mission.id,
    workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id, workflowExecutionGeneration: f.stepRun.executionGeneration,
    ...CANON, requestedByActorId: `workflow:${f.definition.id}`, idempotencyKey: null, status: "queued",
    payload: { issueId: f.issue.id, mutation: "workflow_resume", workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id },
    ...patch,
  });
  const [hb] = await db.insert(heartbeatRuns).values({
    companyId: f.company.id, agentId: f.agent.id, issueId: f.issue.id, status: "queued",
    invocationSource: "assignment", triggerDetail: "system", wakeupRequestId: wake.id,
    contextSnapshot: { issueId: f.issue.id, missionId: f.mission.id, workflowRunId: f.run.id, stepId: f.step.id },
  }).returning();
  await db.update(agentWakeupRequests).set({ runId: hb.id }).where(eq(agentWakeupRequests.id, wake.id));
  return { wake, hb };
}

describe("P0-58 workflow_resume proof & turn-budget continuation safety (embedded PostgreSQL)", () => {
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("p058-wake-proof-");
    const url = new URL(temp.connectionString);
    if (url.hostname !== "127.0.0.1" || ["54329", "5432", "55439"].includes(url.port)) throw new Error("unsafe test DB");
    db = createDb(temp.connectionString);
    await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  }, 60_000);

  afterAll(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    await db?.$client.end({ timeout: 5 });
    await temp?.cleanup();
  });

  it("proves retryCount>=1 dynamic-plan workflow_resume -> turn_budget_continuation child claim end to end", async () => {
    const f = await seedCase({ retryCount: 1, generation: 3 });
    const { file, checkpoint } = await writeCheckpointFile();
    const { wake, hb } = await admitRun(f);
    expect(readWorkflowAttemptProof(wake)).toMatchObject({ retryCount: 1, iterationIndex: 0, executionGeneration: 3 });
    const claimedParent = await claimHeartbeatWithRecoveryGuard(db, hb, new Date());
    const [failedParent] = await db.update(heartbeatRuns).set({
      status: "failed", errorCode: "turn_budget_exceeded", sessionIdAfter: file, finishedAt: new Date(),
    }).where(eq(heartbeatRuns.id, claimedParent!.id)).returning();

    expect(await handleTurnBudgetFailureRetry({
      deps: retryDeps(), run: failedParent!, agent: f.agent, errorCode: "turn_budget_exceeded",
      errorMessage: "turn budget exhausted", exitCode: 1, overload: false, checkpoint, appendRunEvent: async () => undefined,
    })).toEqual({ continuationQueued: true, suppressFallback: true });

    const [childRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, failedParent!.id));
    const [childWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, childRun!.wakeupRequestId!));
    expect(childWake).toMatchObject({ requestKind: "adapter_failed_retry", reason: "adapter_failed_retry", source: "automation" });
    expect(readWorkflowAttemptProof(childWake!)).toMatchObject({ parentHeartbeatRunId: failedParent!.id, retryCount: 1, iterationIndex: 0 });
    const claimedChild = await claimHeartbeatWithRecoveryGuard(db, childRun!, new Date());
    expect(await producerAttempt(db, claimedChild!, f.stepRun)).toEqual({ retryCount: 1, iterationIndex: 0 });
  });

  it("Bug A: deferred -> promoted null-key workflow_resume wake preserves canonical proof at retryCount>=1", async () => {
    const f = await seedCase({ retryCount: 1, generation: 3 });
    const [otherAgent] = await db.insert(agents).values({
      companyId: f.company.id, name: "other-agent", status: "active", role: "engineer", adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {},
    }).returning();
    const [activeRun] = await db.insert(heartbeatRuns).values({
      companyId: f.company.id, agentId: otherAgent.id, issueId: f.issue.id, status: "running", startedAt: new Date(),
    }).returning();
    await db.update(issues).set({ executionRunId: activeRun.id, executionAgentNameKey: "other-agent" }).where(eq(issues.id, f.issue.id));
    expect(await wakeExistingWorkflowStepIssue({
      db, run: f.run, definition: f.definition, step: f.step, stepRunId: f.stepRun.id, stepRunMetadata: f.stepRun.metadata, issueId: f.issue.id,
    })).toBe(true);

    const [deferred] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.workflowStepRunId, f.stepRun.id));
    expect(deferred).toMatchObject({ status: "deferred_issue_execution", reason: "issue_execution_deferred", idempotencyKey: null });
    expect(canonicalServerWorkflowResumeWake(deferred!)).toBe(true);
    const promotedRun = await db.transaction(async (tx) =>
      promoteDeferredWakeupRequest(promotionDeps, tx, { deferred: deferred!, deferredAgent: f.agent, issue: f.issue }));
    const [promotedWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, deferred!.id));
    expect(promotedWake).toMatchObject({ status: "queued", reason: "issue_execution_promoted", idempotencyKey: null });
    expect(canonicalServerWorkflowResumeWake(promotedWake!)).toBe(true);
    const claimed = await claimHeartbeatWithRecoveryGuard(db, promotedRun, new Date());
    expect(await producerAttempt(db, claimed!, f.stepRun)).toEqual({ retryCount: 1, iterationIndex: 0 });
  });

  it("Bug B: delegated artifact handback emits canonical system workflow actor and proves retryCount>=1 claim", async () => {
    const f = await seedCase({ retryCount: 1, generation: 3, issueStatus: "blocked", stepStatus: "failed" });
    await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, status: "running", startedAt: new Date() });
    const [childIssue] = await db.insert(issues).values({
      companyId: f.company.id, missionId: f.mission.id, parentId: f.issue.id, identifier: `CH-${randomUUID().slice(0, 6)}`,
      title: "Child artifact", status: "done", assigneeAgentId: f.agent.id, originKind: "manual",
    }).returning();
    const [childWp] = await db.insert(issueWorkProducts).values({
      companyId: f.company.id, issueId: childIssue.id, type: "document", provider: "local", externalId: "/tmp/doc.md",
      title: "doc.md", status: "active", reviewState: "none", isPrimary: true, healthStatus: "unknown", metadata: {},
    }).returning();

    expect(await handleDelegatedArtifactHandback({
      db, heartbeat: heartbeatService(db), childIssueId: childIssue.id, childWorkProductId: childWp.id,
      requestedByActorType: "agent", requestedByActorId: f.agent.id,
    })).toMatchObject({ status: "handled", wakeupRequested: true });
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.workflowStepRunId, f.stepRun.id));
    expect(wake).toMatchObject({ requestedByActorType: "system", requestedByActorId: `workflow:${f.definition.id}`, requestKind: "workflow_resume" });
    expect(canonicalServerWorkflowResumeWake(wake!)).toBe(true);
    expect(readWorkflowAttemptProof(wake!)).toMatchObject({ retryCount: 1, executionGeneration: 3 });
    const [queued] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake!.runId!));
    const claimed = await claimHeartbeatWithRecoveryGuard(db, queued!, new Date());
    expect(await producerAttempt(db, claimed!, f.stepRun)).toEqual({ retryCount: 1, iterationIndex: 0 });
  });

  it("Bug C: handleTurnBudgetFailureRetry fails closed without throwing when proof enqueue is rejected", async () => {
    const f = await seedCase({ retryCount: 0, generation: 3 });
    const { file, checkpoint } = await writeCheckpointFile();
    const [unprovenWake] = await db.insert(agentWakeupRequests).values({
      companyId: f.company.id, agentId: f.agent.id, issueId: f.issue.id, missionId: f.mission.id,
      workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id, workflowExecutionGeneration: 3,
      ...CANON, requestedByActorId: `workflow:${f.definition.id}`, status: "claimed",
      payload: { issueId: f.issue.id, mutation: "workflow_resume", workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id },
    }).returning();
    const [failedParent] = await db.insert(heartbeatRuns).values({
      companyId: f.company.id, agentId: f.agent.id, issueId: f.issue.id, status: "failed",
      invocationSource: "assignment", triggerDetail: "system", errorCode: "turn_budget_exceeded",
      sessionIdAfter: file, wakeupRequestId: unprovenWake.id, workflowStepRunId: f.stepRun.id,
      workflowExecutionGeneration: 3, startedAt: new Date(Date.now() - 1000), finishedAt: new Date(),
      contextSnapshot: { issueId: f.issue.id, missionId: f.mission.id, workflowRunId: f.run.id, stepId: f.step.id },
    }).returning();
    await db.update(agentWakeupRequests).set({ runId: failedParent.id }).where(eq(agentWakeupRequests.id, unprovenWake.id));

    const events: Array<Record<string, unknown>> = [];
    const result = await handleTurnBudgetFailureRetry({
      deps: retryDeps(), run: failedParent, agent: f.agent, errorCode: "turn_budget_exceeded",
      errorMessage: "turn budget exhausted", exitCode: 1, overload: false, checkpoint,
      appendRunEvent: async (ev) => { events.push(ev as Record<string, unknown>); },
    });
    expect(result).toEqual({ continuationQueued: false, suppressFallback: true });
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "lifecycle", level: "warn", message: "Run failed - turn budget continuation enqueue failed",
      payload: expect.objectContaining({ enqueueError: expect.objectContaining({ message: "heartbeat_workflow_attempt_unproven" }) }),
    }));
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, failedParent.id))).toHaveLength(0);
  });

  it("Bug D: runnable step wakeup reconciler passes stepRunId and stamps canonical proof", async () => {
    const f = await seedCase({ retryCount: 1, generation: 3, runStartedAt: new Date(Date.now() - 10 * 60_000) });
    await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, status: "running", startedAt: new Date() });
    expect(await reconcileRunnableWorkflowStepWakeups(db, 1)).toContainEqual(expect.objectContaining({ runId: f.run.id, action: "recovered" }));
    const [wake] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.workflowRunId, f.run.id), eq(agentWakeupRequests.workflowStepRunId, f.stepRun.id)));
    expect(wake).toMatchObject({ requestKind: "workflow_resume", requestedByActorType: "system", requestedByActorId: `workflow:${f.definition.id}` });
    expect((wake!.payload as Record<string, unknown>).workflowStepRunId).toBe(f.stepRun.id);
    const [queued] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake!.runId!));
    expect(await claimHeartbeatWithRecoveryGuard(db, queued!, new Date())).toMatchObject({ status: "running", workflowStepRunId: f.stepRun.id });
  });

  it("security negatives: rejects bare/empty workflow actorId, external actors, missing proof, cross-company, and stale counters", async () => {
    for (const badActorId of ["workflow", "workflow:", "workflow:   ", null]) {
      expect(canonicalServerWorkflowResumeWake({ ...CANON, requestedByActorId: badActorId })).toBe(false);
    }
    for (const actorType of ["user", "agent"] as const) {
      for (const reason of ["workflow_step_runnable", "issue_execution_deferred", "issue_execution_promoted"]) {
        expect(canonicalServerWorkflowResumeWake({ ...CANON, reason, requestedByActorType: actorType, requestedByActorId: "workflow:wf-1" })).toBe(false);
      }
    }
    for (const badActorId of ["workflow", "workflow:"]) {
      const f = await seedCase({ retryCount: 1, generation: 3 });
      const { hb } = await admitRun(f, { requestedByActorId: badActorId });
      await expect(claimHeartbeatWithRecoveryGuard(db, hb, new Date())).rejects.toThrow("heartbeat_workflow_attempt_unproven");
    }
    const f = await seedCase({ retryCount: 1, generation: 3 }), other = await seedCase({ retryCount: 1, generation: 3 });
    const { wake, hb } = await admitRun(f);
    await db.update(agentWakeupRequests).set({ payload: { issueId: f.issue.id } }).where(eq(agentWakeupRequests.id, wake.id));
    await expect(claimHeartbeatWithRecoveryGuard(db, hb, new Date())).rejects.toThrow("heartbeat_workflow_attempt_unproven");
    const [parentNoProof] = await db.update(heartbeatRuns).set({ workflowStepRunId: f.stepRun.id, workflowExecutionGeneration: 3, startedAt: new Date() })
      .where(eq(heartbeatRuns.id, hb.id)).returning();
    await expect(retryWorkflowIdentity(db, parentNoProof!)).rejects.toThrow("heartbeat_workflow_attempt_unproven");

    const f2 = await seedCase({ retryCount: 1, generation: 3 });
    const { wake: w2, hb: hb2 } = await admitRun(f2);
    await db.update(agentWakeupRequests).set({ companyId: other.company.id }).where(eq(agentWakeupRequests.id, w2.id));
    await expect(claimHeartbeatWithRecoveryGuard(db, hb2, new Date())).rejects.toThrow(/heartbeat_workflow/);

    for (const field of ["executionGeneration", "retryCount"] as const) {
      const f3 = await seedCase({ retryCount: 1, generation: 3 });
      const { hb: hb3 } = await admitRun(f3);
      const claimed = await claimHeartbeatWithRecoveryGuard(db, hb3, new Date());
      await db.update(workflowStepRuns).set(field === "executionGeneration" ? { executionGeneration: 4 } : { retryCount: 2 })
        .where(eq(workflowStepRuns.id, f3.stepRun.id));
      await expect(retryWorkflowIdentity(db, claimed!)).rejects.toThrow(/heartbeat_workflow/);
    }
  });
});
