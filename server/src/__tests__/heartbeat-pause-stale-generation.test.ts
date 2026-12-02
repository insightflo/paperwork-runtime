import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { commitAgentResume } from "../services/heartbeat-agent-resume.js";
import { readPauseControl, type PauseReceipt } from "../services/heartbeat-pause-contract.js";
import * as delivery from "../services/heartbeat-pause-delivery.js";
import { lockPauseFacts, recordPauseScope } from "../services/heartbeat-pause-intents.js";
import { createPauseExecutionObservation, recordPauseQuiescence } from "../services/heartbeat-pause-quiescence.js";
import { attemptPauseResumeDelivery } from "../services/heartbeat-pause-terminal-mission.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db, peer: Db;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("heartbeat-pause-stale-generation-");
  db = createDb(temp.connectionString); peer = createDb(temp.connectionString);
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await db?.$client.end(); await peer?.$client.end(); await temp?.cleanup(); }, 60_000);

async function receipts(agentId: string) {
  return (await peer.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId)))
    .filter(r => r.source === "internal_agent_pause_v1").map(readPauseControl)
    .filter((p): p is PauseReceipt => p.kind === "receipt");
}

/** Real admission, pause-scope, resume-approval and quiescence writers; only the adapter itself is absent. */
async function retainedWorkflowReceipt() {
  const companyId = randomUUID(), agentId = randomUUID(), workflowId = randomUUID();
  const missionId = randomUUID(), issueId = randomUUID(), runId = randomUUID(), stepRunId = randomUUID(), heartbeatId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Stale generation", issuePrefix: "S" + companyId.slice(0, 7) });
  await db.insert(agents).values({ id: agentId, companyId, name: "worker", permissions: { canCreateAgents: true } });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "pause", stepsJson: [] });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "mission" });
  await db.insert(issues).values({ id: issueId, companyId, missionId, assigneeAgentId: agentId, title: "attempt" });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId, missionId, triggeredBy: "board", dispatchAuthorityVersion: 4 });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: "write", issueId,
    status: "running", executionGeneration: 7, retryCount: 2, iterationIndex: 3 });
  const original = await admittedProducer(db, { companyId, agentId, issueId, stepRunId, heartbeatId, status: "running" });
  const input = { companyId, agentId, heartbeatRunIds: [heartbeatId], cause: "manual_pause" as const };
  const paused = await db.transaction(async tx => {
    const t = tx as unknown as Db;
    return recordPauseScope(t, await lockPauseFacts(t, input));
  });
  expect(paused.scope).toBeTruthy();
  await commitAgentResume(db, agentId);
  await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, heartbeatId));
  const [parent] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, heartbeatId));
  const observation = createPauseExecutionObservation();
  await observation.execute(parent, async () => undefined);
  expect(await recordPauseQuiescence(db, parent, observation)).toBe(1);
  const [receipt] = await receipts(agentId);
  expect(receipt.identity.workflow).toMatchObject({ runId, stepRunId, observedAuthorityVersion: 4,
    executionGeneration: 7, retryCount: 2, iterationIndex: 3 });
  expect(receipt.resumeScopeId).toBe(receipt.ownerScopeId);
  expect(receipt.stopped?.heartbeatRunId).toBe(heartbeatId);
  expect(receipt.delivery).toBeNull(); expect(receipt.invalidated).toBeNull();
  return { companyId, agentId, missionId, issueId, runId, stepRunId, heartbeatId, wakeId: original.wakeId, receipt };
}
type World = Awaited<ReturnType<typeof retainedWorkflowReceipt>>;

// Requirement: when the step is redispatched after pause, the frozen generation/authority can never
// accept delivery. The receipt must retire once as stale_generation instead of repeating the same 409.
it.each(["executionGeneration", "observedAuthorityVersion"] as const)("stale %s retires once and leaves the candidate set", async changed => {
  const w = await retainedWorkflowReceipt();
  if (changed === "executionGeneration") {
    await db.update(workflowStepRuns).set({ executionGeneration: 8 }).where(eq(workflowStepRuns.id, w.stepRunId));
  } else {
    await db.update(workflowRuns).set({ dispatchAuthorityVersion: 5 }).where(eq(workflowRuns.id, w.runId));
  }
  await attemptPauseResumeDelivery(db, w.agentId, w.receipt.id);
  const [saved] = await receipts(w.agentId);
  expect(saved.invalidated?.cause).toBe("stale_generation");
  expect(saved.invalidated?.at).toEqual(expect.any(String));
  expect(saved.delivery).toBeNull();
  expect(await delivery.selectPauseResumeCandidates(peer, w.agentId)).toHaveLength(0);
  await attemptPauseResumeDelivery(db, w.agentId, w.receipt.id);
  expect(await receipts(w.agentId)).toEqual([saved]);
  expect(await peer.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, w.agentId))).toHaveLength(1);
}, 30_000);

// Requirement: an independently cancelled step can never accept delivery even while the parent
// workflow, authority version and frozen counters still match. It must retire once, not loop on 409.
it("an independently cancelled step retires once as stale_generation", async () => {
  const w = await retainedWorkflowReceipt();
  // The legacy 0046 inline CHECK on workflow_step_runs.status predates the cancelled step domain that
  // live delivery (heartbeat-pause-delivery.ts) and cancellation readers already treat as terminal, so
  // this test drops it in the isolated test database only to reproduce that reachable state.
  await db.execute(sql`ALTER TABLE workflow_step_runs DROP CONSTRAINT IF EXISTS workflow_step_runs_status_check`);
  await db.update(workflowStepRuns).set({ status: "cancelled" }).where(eq(workflowStepRuns.id, w.stepRunId));
  await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, w.runId));
  const [workflow] = await peer.select().from(workflowRuns).where(eq(workflowRuns.id, w.runId));
  const [step] = await peer.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.stepRunId));
  expect(workflow.status).toBe("running"); expect(step.status).toBe("cancelled");
  expect(workflow.dispatchAuthorityVersion).toBe(4);
  expect(step).toMatchObject({ executionGeneration: 7, retryCount: 2, iterationIndex: 3 });
  await attemptPauseResumeDelivery(db, w.agentId, w.receipt.id);
  const [saved] = await receipts(w.agentId);
  expect(saved.invalidated?.cause).toBe("stale_generation");
  expect(saved.invalidated?.at).toEqual(expect.any(String));
  expect(saved.delivery).toBeNull();
  expect(await delivery.selectPauseResumeCandidates(peer, w.agentId)).toHaveLength(0);
  await attemptPauseResumeDelivery(db, w.agentId, w.receipt.id);
  expect(await receipts(w.agentId)).toEqual([saved]);
  expect(await peer.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, w.agentId))).toHaveLength(1);
}, 30_000);

// Negative contract: unchanged frozen identity is never retired. A waiting workflow retry is the
// ordinary reason delivery keeps waiting, so no child run or warning is produced.
it("matching generation and authority are not retired and keep waiting normally", async () => {
  const w: World = await retainedWorkflowReceipt();
  await db.update(workflowStepRuns).set({ metadata: { workflowRetry: {
    state: "waiting", retryNumber: 2, maxRetries: 3, nextEligibleAt: new Date(Date.now() + 60_000).toISOString(),
    sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: null,
  } } }).where(eq(workflowStepRuns.id, w.stepRunId));
  const warn = vi.spyOn(logger, "warn");
  await attemptPauseResumeDelivery(db, w.agentId, w.receipt.id);
  expect(warn).not.toHaveBeenCalled();
  const [waiting] = await receipts(w.agentId);
  expect(waiting.invalidated).toBeNull(); expect(waiting.delivery).toBeNull();
  expect(await delivery.selectPauseResumeCandidates(peer, w.agentId)).toHaveLength(1);
  expect(await peer.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, w.agentId))).toHaveLength(1);
}, 30_000);
