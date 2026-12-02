import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  heartbeatRuns,
  issueWorkProducts,
  issues,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { database } from "./helpers/qa-receipt-fixture.js";
import { agentArtifactFixture } from "./helpers/agent-artifact-tool-fixture.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { executeAgentArtifactTool } from "../services/workflow/agent-artifact-tool.js";
import { loadExecutionDefinition } from "../services/workflow/execution-definition.js";
import { buildMissionSupervisionContext } from "../services/missions/mission-supervision-context.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { applyOwnerToolRecovery } from "../services/missions/owner-tool-recovery.js";
import { loadOwnerToolSourceFacts } from "../services/missions/owner-tool-recovery-eligibility.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("owner tool recovery success evidence (real DB)", () => {
  it("settles an agent artifact toolQueue with settledAt while preserving claim identity", async () => {
    const f = await agentArtifactFixture();
    await executeAgentArtifactTool({
      db: f.db,
      companyId: f.companyId,
      agentId: f.agentId,
      toolName: "local-qa",
      parameters: {},
      requestId: randomUUID(),
      heartbeatRunId: f.calls.qa.heartbeatId,
    }, async () => ({ status: 200 as const, body: { data: { ok: true } } }));

    const step = await f.step("qa");
    const queue = step.metadata.toolQueue as Record<string, unknown>;
    expect(queue).toMatchObject({
      status: "settled",
      settledAt: expect.any(String),
      claimedAt: expect.any(String),
      heartbeatRunId: f.calls.qa.heartbeatId,
      requestId: step.lastDispatchRequestId,
      executionGeneration: step.executionGeneration,
      retryCount: step.retryCount,
      iterationIndex: step.iterationIndex,
    });
    expect(Number.isFinite(Date.parse(String(queue.settledAt)))).toBe(true);
  });

  async function seedRecoverableSource() {
    const db = database();
    const s = await seedToolRecoveryScenario({ db, artifactExists: true, captureExecutionDefinitionSnapshot: true });
    roots.push(s.tempRoot);
    const requestId = randomUUID();
    const heartbeatRunId = randomUUID();
    const claimedAt = "2026-07-06T04:52:48.000Z";
    const queue = {
      status: "settled",
      settledAt: "2026-07-06T04:53:00.000Z",
      claimedAt,
      heartbeatRunId,
      requestId,
      executionGeneration: 0,
      retryCount: 0,
      iterationIndex: 0,
    };
    await db.update(workflowStepRuns).set({
      lastDispatchRequestId: requestId,
      metadata: {
        toolInvocation: {
          requestId,
          toolName: "collect-us-stockflow",
          args: { secret: "raw invocation payload" },
          dispatchedAt: "2026-07-06T04:52:48.000Z",
        },
        toolResult: {
          requestId,
          toolName: "collect-us-stockflow",
          success: false,
          error: "missing env root",
          stdout: "raw stdout payload",
          data: { secret: "raw result payload" },
          completedAt: "2026-07-06T04:56:23.000Z",
        },
        toolQueue: queue,
        executionControls: { deleteAfterUse: true },
      },
    }).where(eq(workflowStepRuns.id, s.stepRunId));

    const [card] = await db.select().from(issues).where(eq(issues.id, s.recoveryIssueId));
    await db.insert(heartbeatRuns).values({
      id: heartbeatRunId,
      companyId: s.companyId,
      agentId: s.ownerAgentId,
      issueId: card.id,
      status: "succeeded",
    });
    const recoveryTarget = {
      kind: "tool_step" as const,
      workflowRunId: s.workflowRunId,
      stepRunId: s.stepRunId,
      expectedAuthorityVersion: 0,
      expectedExecutionGeneration: 0,
      failedDispatchRequestId: requestId,
    };
    await db.insert(workflowTransitionEvents).values({
      companyId: s.companyId,
      missionId: s.missionId,
      issueId: card.id,
      workflowRunId: s.workflowRunId,
      workflowStepRunId: s.stepRunId,
      eventType: "owner_tool_recovery_target_v1",
      layer: "mission_owner_recovery",
      idempotencyKey: `owner-tool-card:${s.stepRunId}`,
      payload: { schemaVersion: 1, kind: "tool_step", workflowRunId: s.workflowRunId, stepRunId: s.stepRunId },
    });
    await recordMissionOwnerDecision({
      db,
      issue: { id: card.id, companyId: s.companyId, missionId: s.missionId },
      heartbeatRunId,
      sourceIssueId: card.originId,
      submission: { decision: "recover_artifact", recoveryTarget, sourceIssueRef: card.id },
    });
    const workProductId = randomUUID();
    await db.insert(issueWorkProducts).values({
      id: workProductId,
      companyId: s.companyId,
      issueId: card.id,
      type: "file",
      provider: "local",
      title: "recovered.json",
      externalId: s.artifactPath,
      status: "active",
      isPrimary: true,
      metadata: { path: s.artifactPath },
    });
    await db.insert(activityLog).values({
      companyId: s.companyId,
      actorType: "agent",
      actorId: s.ownerAgentId,
      action: "issue.workflow_artifact_registered",
      entityType: "issue",
      entityId: card.id,
      details: { workProductId },
    });
    return { s, card, requestId, claimedAt, queueHeartbeatRunId: heartbeatRunId };
  }

  it("keeps sanitized recover_artifact success evidence eligible without retaining raw payloads", async () => {
    const db = database();
    const seeded = await seedRecoverableSource();
    const { s, requestId, claimedAt } = seeded;
    const c = await buildMissionSupervisionContext(db, { missionId: s.missionId });
    const issue = c.missionIssueById.get(s.recoveryIssueId)!;
    const sourceIssue = c.missionIssueById.get(issue.originId!)!;

    const applied = await applyOwnerToolRecovery({ db, mission: c.mission, issue, sourceIssue, stepRows: c.stepRows, apply: true });

    expect(applied?.outcome).toMatchObject({ kind: "artifact_recovered", reason: "artifact_recovered_no_dispatch_claim" });
    const [completed] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.stepRunId));
    expect(completed.status).toBe("completed");
    const completedAt = completed.completedAt!.toISOString();
    const metadata = completed.metadata as Record<string, any>;
    expect(metadata.retentionDeleted).toMatchObject({ deleteAfterUse: true, success: true });
    expect(metadata.toolResult).toMatchObject({
      requestId,
      success: true,
      recoveredBy: "owner-action",
      artifactPath: s.artifactPath,
      completedAt,
    });
    expect(metadata.toolResult).not.toHaveProperty("data");
    expect(metadata.toolResult).not.toHaveProperty("stdout");
    expect(metadata.toolResult).not.toHaveProperty("stderr");
    expect(metadata.toolInvocation).toEqual({ requestId });
    expect(metadata.toolQueue).toMatchObject({
      status: "settled",
      settledAt: completedAt,
      claimedAt,
      requestId,
      executionGeneration: 0,
      retryCount: 0,
      iterationIndex: 0,
    });

    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
    const facts = await loadOwnerToolSourceFacts({ db, mission: c.mission, run, stepRun: completed });
    expect(facts.state).toMatchObject({ kind: "source_recovered", requestId, completedAt });
    const execution = await loadExecutionDefinition(db, s.workflowRunId, { requireHistorical: false });
    expect(execution.steps.some((step) => step.id === "collect-us-stockflow")).toBe(true);
  });

  it("still fails closed when completed evidence is genuinely missing or the source failed", async () => {
    const db = database();
    const s = await seedToolRecoveryScenario({ db, artifactExists: true, captureExecutionDefinitionSnapshot: true });
    roots.push(s.tempRoot);
    const requestId = randomUUID();
    const completedAt = new Date("2026-07-06T04:56:23.000Z");
    const evidence = {
      toolResult: { requestId, success: true, completedAt: completedAt.toISOString() },
      toolInvocation: { requestId },
      toolQueue: { status: "settled" },
    };
    await db.update(workflowStepRuns).set({
      status: "completed",
      completedAt,
      lastDispatchRequestId: requestId,
      metadata: evidence,
    }).where(eq(workflowStepRuns.id, s.stepRunId));
    const c = await buildMissionSupervisionContext(db, { missionId: s.missionId });
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
    let [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.stepRunId));

    await expect(loadOwnerToolSourceFacts({ db, mission: c.mission, run, stepRun }))
      .resolves.toMatchObject({ state: { kind: "held", reason: "source_success_evidence_missing" } });

    await db.update(workflowStepRuns).set({ status: "failed" }).where(eq(workflowStepRuns.id, s.stepRunId));
    [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.stepRunId));
    await expect(loadOwnerToolSourceFacts({ db, mission: c.mission, run, stepRun }))
      .resolves.toMatchObject({ state: { kind: "failed_source" } });
  });
});
