// S1-10 acceptance a/b/c/c2: a queued or deferred wake promoted into a run must move its
// pending workflow step to running (same fields the issue-state sync writes), while stale
// generations, cancelled runs, foreign-company steps, completed steps and retry-waiting
// steps stay untouched and the promotion itself still succeeds.
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, heartbeatRuns, issues, workflowRuns, workflowStepRuns } from "@paperwork/db";
import {
  CANON, database, insertQueuedStepWake, promoteQueuedDirect, promotionDeps, queueDeps,
  readIssueRow, readStep, readWakeRow, seedStepWorld,
} from "./helpers/promoted-step-fixture.js";
import { promoteDeferredWakeupRequest } from "../services/heartbeat-followup-promotion.js";
import { promoteQueuedWakeupRequest as promoteViaQueue } from "../services/heartbeat-followup-queue.js";
import { claimHeartbeatWithRecoveryGuard } from "../services/heartbeat-recovery-guard.js";
import { executeAgentArtifactTool } from "../services/workflow/agent-artifact-tool.js";
import { wakeExistingWorkflowStepIssue } from "../services/workflow/workflow-step-wake.js";

vi.setConfig({ testTimeout: 30_000 });

describe("S1-10 promoted queued/deferred wake moves its workflow step to running (embedded PostgreSQL)", () => {
  it("a: queued wake promoted through the real queue path: step running with startedAt; artifact tool binding no longer refused", async () => {
    const w = await seedStepWorld();
    // The agent was busy on this mission before (finished run); the step wake stayed queued.
    await database().insert(heartbeatRuns).values({
      companyId: w.company.id, agentId: w.agent.id, issueId: null, status: "succeeded",
      startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 60_000),
      invocationSource: "timer", contextSnapshot: { missionId: w.mission.id },
    });
    const wake = await insertQueuedStepWake(w);
    expect(wake).toMatchObject({ status: "queued", runId: null, workflowStepRunId: w.stepRun.id });
    expect((await readStep(w.stepRun.id)).status).toBe("pending");

    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    expect(promoted).toMatchObject({ status: "queued", issueId: w.issue.id, agentId: w.agent.id });
    expect(await readWakeRow(wake.id)).toMatchObject({ runId: promoted!.id, status: "queued" });

    // Claiming is the next real step; the agent's artifact tool call must bind against the step.
    // Pre-fix this failed with artifact_tool_step_binding_required because the step was still pending.
    const claimed = await claimHeartbeatWithRecoveryGuard(database(), promoted!, new Date());
    expect(claimed).toMatchObject({
      status: "running", workflowStepRunId: w.stepRun.id, workflowExecutionGeneration: w.stepRun.executionGeneration,
    });
    const tool = await executeAgentArtifactTool({
      db: database(), companyId: w.company.id, agentId: w.agent.id, toolName: "s1-10-unregistered-tool",
      parameters: {}, requestId: "s1-10-artifact-req-1", heartbeatRunId: claimed!.id,
    }, async () => ({ status: 200 as const, body: {} }));
    expect(tool.status).toBe(422);
    expect(tool.body.error).toBe("artifact_contract_required");

    const step = await readStep(w.stepRun.id);
    expect(step.status).toBe("running");
    expect(step.startedAt).not.toBeNull();
    expect(step.completedAt).toBeNull();
    expect(step.issueId).toBe(w.issue.id);
    expect(step.executionGeneration).toBe(w.stepRun.executionGeneration);
    expect(step.dispatchOwnerWakeupRequestId).toBeNull(); // dispatch owner fields stay with the claim.
    expect(await readIssueRow(w.issue.id)).toMatchObject({ status: "in_progress", executionRunId: promoted!.id });
  });

  it("b: deferred wake promoted: step running with startedAt", async () => {
    const w = await seedStepWorld();
    const [otherAgent] = await database().insert(agents).values({
      companyId: w.company.id, name: "other-agent", status: "active", role: "engineer",
      adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {},
    }).returning();
    const [busyRun] = await database().insert(heartbeatRuns).values({
      companyId: w.company.id, agentId: otherAgent.id, issueId: w.issue.id, status: "running", startedAt: new Date(),
    }).returning();
    await database().update(issues)
      .set({ executionRunId: busyRun.id, executionAgentNameKey: "other-agent" })
      .where(eq(issues.id, w.issue.id));
    expect(await wakeExistingWorkflowStepIssue({
      db: database(), run: w.run, definition: w.definition, step: w.step,
      stepRunId: w.stepRun.id, stepRunMetadata: w.stepRun.metadata, issueId: w.issue.id,
    })).toBe(true);
    const [deferred] = await database().select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.workflowStepRunId, w.stepRun.id));
    expect(deferred).toMatchObject({ status: "deferred_issue_execution" });
    expect((await readStep(w.stepRun.id)).status).toBe("pending");

    const promotedRun = await database().transaction(tx =>
      promoteDeferredWakeupRequest(promotionDeps, tx, { deferred: deferred!, deferredAgent: w.agent, issue: w.issue }));
    const step = await readStep(w.stepRun.id);
    expect(step.status).toBe("running");
    expect(step.startedAt).not.toBeNull();
    expect(step.completedAt).toBeNull();
    expect(promotedRun.issueId).toBe(w.issue.id);
    expect(await readIssueRow(w.issue.id)).toMatchObject({ status: "in_progress", executionRunId: promotedRun.id });
  });

  it("c: stale generation, cancelled run, foreign-company step and completed step stay unchanged while promotion succeeds", async () => {
    const stale = await seedStepWorld();
    const staleWake = await insertQueuedStepWake(stale);
    await database().update(workflowStepRuns).set({ executionGeneration: stale.stepRun.executionGeneration + 1 })
      .where(eq(workflowStepRuns.id, stale.stepRun.id));
    expect(await promoteQueuedDirect(stale, staleWake)).toMatchObject({ issueId: stale.issue.id });
    expect(await readStep(stale.stepRun.id)).toMatchObject({ status: "pending", startedAt: null });

    const cancelled = await seedStepWorld();
    const cancelledWake = await insertQueuedStepWake(cancelled);
    await database().update(workflowRuns).set({ status: "cancelled" })
      .where(eq(workflowRuns.id, cancelled.run.id));
    expect(await promoteQueuedDirect(cancelled, cancelledWake)).toMatchObject({ issueId: cancelled.issue.id });
    expect(await readStep(cancelled.stepRun.id)).toMatchObject({ status: "pending", startedAt: null });

    const foreign = await seedStepWorld(), other = await seedStepWorld();
    const [foreignWake] = await database().insert(agentWakeupRequests).values({
      companyId: foreign.company.id, agentId: foreign.agent.id, issueId: foreign.issue.id,
      missionId: foreign.mission.id, workflowRunId: foreign.run.id, workflowStepRunId: other.stepRun.id,
      workflowExecutionGeneration: other.stepRun.executionGeneration, ...CANON,
      requestedByActorId: `workflow:${foreign.definition.id}`, status: "queued",
      payload: { issueId: foreign.issue.id },
    }).returning();
    expect(await promoteQueuedDirect(foreign, foreignWake!)).toMatchObject({ issueId: foreign.issue.id });
    expect(await readStep(other.stepRun.id)).toMatchObject({ status: "pending", startedAt: null });
    expect((await readStep(other.stepRun.id)).issueId).toBe(other.issue.id);

    const completed = await seedStepWorld({ stepStatus: "completed", stepCompletedAt: new Date(Date.now() - 60_000) });
    const completedWake = await insertQueuedStepWake(completed);
    expect(await promoteQueuedDirect(completed, completedWake)).toMatchObject({ issueId: completed.issue.id });
    expect(await readStep(completed.stepRun.id)).toMatchObject({ status: "completed" });
    expect((await readStep(completed.stepRun.id)).completedAt).toEqual(completed.stepRun.completedAt);
  });

  it("c2: a rework step with iterationIndex>0 becomes running; a retry-waiting step stays pending", async () => {
    const rework = await seedStepWorld({ iterationIndex: 1 });
    const reworkWake = await insertQueuedStepWake(rework);
    expect(await promoteQueuedDirect(rework, reworkWake)).toMatchObject({ issueId: rework.issue.id });
    expect(await readStep(rework.stepRun.id)).toMatchObject({ status: "running", iterationIndex: 1 });
    expect((await readStep(rework.stepRun.id)).startedAt).not.toBeNull();

    const waiting = await seedStepWorld({ stepMetadata: {
      workflowRetry: { state: "waiting", retryNumber: 1, maxRetries: 2, nextEligibleAt: new Date(Date.now() + 3_600_000).toISOString() },
    } });
    const waitingWake = await insertQueuedStepWake(waiting);
    expect(await promoteQueuedDirect(waiting, waitingWake)).toMatchObject({ issueId: waiting.issue.id });
    expect(await readStep(waiting.stepRun.id)).toMatchObject({ status: "pending", startedAt: null });
    expect(await readIssueRow(waiting.issue.id)).toMatchObject({ status: "in_progress" });
  });
});
