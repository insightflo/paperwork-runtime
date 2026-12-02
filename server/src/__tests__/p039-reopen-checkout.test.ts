import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { expect, it } from "vitest";
import { agents, agentWakeupRequests, heartbeatRuns, issues, workflowStepRuns } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { heartbeatService } from "../services/heartbeat.js";
import { ISSUE_RUN_START_STATUSES } from "../services/heartbeat-queue-lifecycle.js";
import { promoteStoredDeferredWakes } from "../services/heartbeat-stored-recovery-admission.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { settleDispatchBoundTerminalFailure } from "../services/heartbeat-dispatch-settle.js";
import { database, fixture } from "./helpers/heartbeat-producer-fixture.js";

type Actor =
  | { type: "agent"; source: "agent_jwt"; companyId: string; agentId: string; runId?: string }
  | { type: "board"; source: "local_implicit"; userId: string; companyIds?: string[] };

function app(actor: Actor) {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => {
    (req as typeof req & { actor: Actor }).actor = actor;
    next();
  });
  instance.use("/api", workflowAgentApiRoutes(database()));
  instance.use(errorHandler);
  return instance;
}

it("promotes a reopened workflow issue through deferred wake promotion and accepts agent plus board artifact registration", async () => {
  const f = await fixture();
  const db = database();
  const blockerId = randomUUID();
  const blockerAgentId = randomUUID();
  await db.insert(agents).values({
    id: blockerAgentId,
    companyId: f.companyId,
    name: "Blocker",
    status: "active",
    adapterType: "codex_local",
  });
  await db.insert(heartbeatRuns).values({
    id: blockerId,
    companyId: f.companyId,
    agentId: blockerAgentId,
    status: "running",
    startedAt: new Date(),
  });
  await db.update(issues).set({ status: "in_progress", checkoutRunId: blockerId }).where(eq(issues.id, f.issueId));

  await f.wake();
  const [deferred] = await db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.issueId, f.issueId),
    eq(agentWakeupRequests.status, "deferred_issue_execution"),
  ));
  expect(deferred).toMatchObject({ runId: null, workflowStepRunId: f.stepRunId, workflowExecutionGeneration: 7 });
  expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]).toMatchObject({
    status: "in_progress",
    checkoutRunId: blockerId,
    executionRunId: null,
  });

  await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, blockerId));
  await db.update(issues).set({
    status: "todo",
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
  }).where(eq(issues.id, f.issueId));

  const promoted = await promoteStoredDeferredWakes(db, {
    deferredWakeContextKey: "_paperclipWakeContext",
    issueRunStartStatuses: ISSUE_RUN_START_STATUSES,
    enrichWakeContextSnapshot: (input) => ({
      contextSnapshot: input.contextSnapshot,
      issueIdFromPayload: null,
      commentIdFromPayload: null,
      taskKey: null,
      wakeCommentId: null,
    }),
    resolveSessionBeforeForWakeup: async () => null,
  }, f.agent, 1, isWorkflowStepResumeWake);
  expect(promoted).toHaveLength(1);
  await db.update(heartbeatRuns).set({
    status: "running",
    startedAt: new Date(),
    workflowStepRunId: f.stepRunId,
    workflowExecutionGeneration: 7,
  }).where(eq(heartbeatRuns.id, promoted[0]!.id));
  const [promotedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, deferred!.id));
  expect(promotedRun).toBeTruthy();
  const promotedIssue = (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  expect(promotedIssue).toMatchObject({
    status: "in_progress",
    executionRunId: promotedRun!.id,
    checkoutRunId: promotedRun!.id,
  });
  expect(promotedRun).toMatchObject({
    status: "running",
    workflowStepRunId: f.stepRunId,
    workflowExecutionGeneration: 7,
  });

  const agentResponse = await request(app({
    type: "agent",
    source: "agent_jwt",
    companyId: f.companyId,
    agentId: f.agentId,
    runId: promotedRun!.id,
  }))
    .post(`/api/issues/${f.issueId}/workflow/artifacts`)
    .send({ path: f.file, type: "document" });
  expect(agentResponse.status).toBe(201);
  expect(agentResponse.body.metadata.workflowProducer).toMatchObject({
    heartbeatRunId: promotedRun!.id,
    stepRunId: f.stepRunId,
    executionGeneration: 7,
  });
  expect(agentResponse.body.metadata.workflowProducer.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(agentResponse.body.metadata.workflowProducer.byteSize).toBeGreaterThanOrEqual(0);

  const boardFile = path.join(path.dirname(f.file), "board-restored.md");
  await writeFile(boardFile, "# restored\n", "utf8");
  const boardResponse = await request(app({
    type: "board",
    source: "local_implicit",
    userId: "board-operator",
    companyIds: [f.companyId],
  }))
    .post(`/api/issues/${f.issueId}/workflow/artifacts`)
    .send({ path: boardFile, type: "document" });
  expect(boardResponse.status).toBe(201);
  expect(boardResponse.body.metadata.workflowProducer).toMatchObject({
    heartbeatRunId: promotedRun!.id,
    stepRunId: f.stepRunId,
    executionGeneration: 7,
  });
  expect(boardResponse.body.metadata.workflowProducer.sha256).toMatch(/^[a-f0-9]{64}$/);

}, 60000);

it("settles a retry-exhausted workflow failure through the typed retry wakeup when the child run lacks copied columns", async () => {
  const f = await fixture();
  const db = database();
  const wakeId = randomUUID();
  const runId = randomUUID();
  const finishedAt = new Date();
  await db.insert(agentWakeupRequests).values({
    id: wakeId,
    companyId: f.companyId,
    agentId: f.agentId,
    source: "automation",
    triggerDetail: "system",
    reason: "process_lost_retry",
    requestKind: "process_lost_retry",
    issueId: f.issueId,
    workflowRunId: f.workflowRunId,
    workflowStepRunId: f.stepRunId,
    workflowExecutionGeneration: 7,
    status: "claimed",
    runId,
  });
  await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId: f.companyId,
    agentId: f.agentId,
    issueId: f.issueId,
    status: "failed",
    startedAt: new Date(finishedAt.getTime() - 1000),
    finishedAt,
    error: "no_progress_loop: repeated identical dispatch without observable progress",
    wakeupRequestId: wakeId,
  });

  await settleDispatchBoundTerminalFailure({ db, run: (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]! });

  const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.stepRunId));
  expect(step).toMatchObject({
    status: "failed",
    lastDispatchErrorSummary: "no_progress_loop: repeated identical dispatch without observable progress",
  });
  expect(step!.lastDispatchErrorAt).toEqual(finishedAt);
  expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]).toMatchObject({ status: "blocked" });
});

it("does not settle a newer workflow generation from an older directly bound terminal run", async () => {
  const f = await fixture();
  const db = database();
  const runId = randomUUID();
  const finishedAt = new Date();
  await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
  await db.update(workflowStepRuns).set({ executionGeneration: 8 }).where(eq(workflowStepRuns.id, f.stepRunId));
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId: f.companyId,
    agentId: f.agentId,
    issueId: f.issueId,
    status: "failed",
    startedAt: new Date(finishedAt.getTime() - 1000),
    finishedAt,
    error: "no_progress_loop: stale terminal failure",
    workflowStepRunId: f.stepRunId,
    workflowExecutionGeneration: 7,
  });

  await settleDispatchBoundTerminalFailure({ db, run: (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]! });

  const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.stepRunId));
  expect(step).toMatchObject({
    status: "running",
    executionGeneration: 8,
    lastDispatchErrorSummary: null,
  });
  expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]).toMatchObject({ status: "in_progress" });
});
