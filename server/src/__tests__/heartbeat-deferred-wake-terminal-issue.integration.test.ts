// S1-51: a deferred issue-execution wake must be rejected when its issue is already terminal.
// (a/d) drain lane: promoteTerminalIssueWake terminal-fails a deferred comment/resume wake on a
// done/cancelled issue instead of promoting it; (c) the workflow_resume-on-done exception still
// promotes and starts the bound step; (b) the legacy in-tx release lane driven by the public
// heartbeatService.cancelRun contract fails the same wake on a done issue.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings, issues,
  missions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService, DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { createHeartbeatTerminalReleaseDrain } from "../services/heartbeat-terminal-release-drain.js";
import { ISSUE_RUN_START_STATUSES } from "../services/heartbeat-queue-lifecycle.js";
import { createTerminalReleaseManifest, writeTerminalReleaseManifest } from "../services/heartbeat-terminal-release-continuation.js";
import { HEARTBEAT_ACTUAL_DRAIN_EVENT_TYPE, type HeartbeatActualDrainIdentity } from "../services/heartbeat-actual-drain.js";
import { WORKFLOW_ATTEMPT_PROOF_KEY } from "../services/heartbeat-finalization/workflow-attempt-proof.js";
import type { HeartbeatFollowupPromotionDeps } from "../services/heartbeat-followup-promotion.js";

const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", async original => ({
  ...await original<typeof import("../adapters/index.js")>(),
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
}));
const completed = {
  exitCode: 0, signal: null, timedOut: false, usage: null,
  provider: "test", model: "test", resultJson: null, runtimeServices: [],
};
vi.setConfig({ testTimeout: 30_000 });
let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let root: string;
const readWake = async (id: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0]!;
const readIssue = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
const readStep = async (id: string) => (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, id)))[0]!;
const runsForWake = async (id: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, id));

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("s151-deferred-terminal-");
  db = createDb(temp.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "s151-deferred-terminal-"));
  vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
  vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(root, "storage"));
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "33".repeat(32));
  await db.insert(instanceSettings).values({ singletonKey: "default",
    experimental: { enableHeartbeatFinalizationV1: false } });
}, 60_000);
afterEach(async () => {
  await waitForHeartbeatExecutionsToDrain(db);
  adapter.mockReset().mockResolvedValue(completed);
});
afterAll(async () => {
  if (db) { await waitForHeartbeatExecutionsToDrain(db); await db.$client.end({ timeout: 5 }); }
  await temp?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
}, 60_000);

const promotionDeps: HeartbeatFollowupPromotionDeps = {
  deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
  issueRunStartStatuses: ISSUE_RUN_START_STATUSES,
  enrichWakeContextSnapshot: ({ contextSnapshot }) => ({ contextSnapshot,
    issueIdFromPayload: null, commentIdFromPayload: null, taskKey: null, wakeCommentId: null }),
  resolveSessionBeforeForWakeup: async () => null,
};
function drainRun() {
  return createHeartbeatTerminalReleaseDrain({ db, terminalContinuationInflight: new Set<string>(),
    deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY, followupPromotionDeps: promotionDeps,
    startNextQueuedRunForAgent: async () => null, enqueueWakeup: async () => null,
    connectCorrectionDelivery: async () => ({ run: null }),
  }).runTerminalReleaseContinuation;
}

/** Drain-lane fixture: a settled producer attempt (manifest + exact drain receipt) whose issue
 *  still carries one deferred wake. `deferred.stepRunId` binds the wake to a step of the issue. */
async function seedDrainWorld(opts: {
  issueStatus: string;
  reworkStep?: boolean;
  deferred: { requestKind: string | null; stepRunId: "source" | "rework";
    payload?: Record<string, unknown>; ctx: Record<string, unknown> };
}) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
  const workflowRunId = randomUUID(), workflowId = randomUUID(), issueId = randomUUID();
  const sourceStepRunId = randomUUID(), heartbeatRunId = randomUUID(), producerWakeId = randomUUID();
  const deferredId = randomUUID(), now = new Date();
  const executionToken = randomUUID(), leaseToken = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "S151Co", issuePrefix: `T${randomUUID().slice(0, 5)}` });
  await db.insert(agents).values({ id: agentId, companyId, name: "s151-agent", status: "active",
    adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "s151", status: "active" });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "s151-flow",
    stepsJson: [{ id: "step" }, ...(opts.reworkStep ? [{ id: "rework" }] : [])] });
  await db.insert(workflowRuns).values({ id: workflowRunId, companyId, workflowId, missionId, status: "running",
    triggeredBy: "test", startedAt: now, metadata: {} });
  await db.insert(issues).values({ id: issueId, companyId, missionId, title: "s151 issue", status: opts.issueStatus });
  await db.insert(workflowStepRuns).values({ id: sourceStepRunId, workflowRunId, stepId: "step", issueId,
    status: "completed", executionGeneration: 0, retryCount: 0, iterationIndex: 0, metadata: {},
    dispatchOwnerHeartbeatRunId: heartbeatRunId, dispatchOwnerWakeupRequestId: producerWakeId });
  let reworkStepRunId: string | null = null;
  if (opts.reworkStep) {
    reworkStepRunId = randomUUID();
    await db.insert(workflowStepRuns).values({ id: reworkStepRunId, workflowRunId, stepId: "rework",
      issueId, status: "pending", executionGeneration: 0, retryCount: 0, iterationIndex: 0, metadata: {} });
  }
  await db.insert(agentWakeupRequests).values({ id: producerWakeId, companyId, agentId, source: "workflow",
    triggerDetail: "system", reason: "workflow_step_runnable", requestKind: "workflow_resume",
    requestedByActorType: "system", requestedByActorId: "workflow:s151", status: "completed",
    missionId, issueId, workflowRunId, workflowStepRunId: sourceStepRunId,
    workflowExecutionGeneration: 0, runId: heartbeatRunId,
    payload: { [WORKFLOW_ATTEMPT_PROOF_KEY]: { schemaVersion: 1, companyId, missionId, workflowRunId,
      stepRunId: sourceStepRunId, executionGeneration: 0, retryCount: 0, iterationIndex: 0, agentId,
      issueId, wakeupRequestId: producerWakeId, parentHeartbeatRunId: null } } });
  await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId, agentId, issueId,
    wakeupRequestId: producerWakeId, invocationSource: "on_demand", status: "succeeded",
    finalizationVersion: 1, executionScopeKind: "workflow_step", workflowStepRunId: sourceStepRunId,
    workflowExecutionGeneration: 0, executionEpoch: 0, executionToken, executorOwnerId: "default",
    executorOwnerLeaseEpoch: 1, executorOwnerLeaseToken: leaseToken, executorOwnerReleasedAt: now,
    terminalOutcome: "succeeded", terminalDecisionSource: "adapter_success", processPid: null,
    startedAt: now, finishedAt: now, resultJson: { retained: heartbeatRunId }, retryOfRunId: null,
    processLossRetryCount: 0 });
  const deferredStepRunId = opts.deferred.stepRunId === "rework" ? reworkStepRunId! : sourceStepRunId;
  await db.insert(agentWakeupRequests).values({ id: deferredId, companyId, agentId, source: "assignment",
    triggerDetail: null, reason: "issue_execution_deferred", status: "deferred_issue_execution",
    requestKind: opts.deferred.requestKind, issueId, missionId, workflowRunId,
    workflowStepRunId: deferredStepRunId, workflowExecutionGeneration: 0, runId: null,
    payload: { issueId, workflowRunId, workflowStepRunId: deferredStepRunId, ...(opts.deferred.payload ?? {}),
      [DEFERRED_WAKE_CONTEXT_KEY]: { issueId, workflowRunId, workflowStepRunId: deferredStepRunId,
        ...opts.deferred.ctx } } });
  const identity: HeartbeatActualDrainIdentity = { companyId, missionId, workflowRunId,
    dispatchAuthorityVersion: 0, workflowStepRunId: sourceStepRunId, stepId: "step", issueId,
    heartbeatRunId, wakeupRequestId: producerWakeId, executionGeneration: 0, retryCount: 0,
    iterationIndex: 0, executionScopeKind: "workflow_step", executionEpoch: 0, executionToken,
    executorOwnerId: "default", ownerLeaseEpoch: 1, ownerLeaseToken: leaseToken, retryOfRunId: null,
    processLossRetryCount: 0, ancestry: { rootHeartbeatRunId: heartbeatRunId,
      rootWakeupRequestId: producerWakeId } };
  const manifest = createTerminalReleaseManifest(identity, agentId, [
    { stage: "issue_promotion", action: { kind: "promote_issue_wakes", companyId, issueId } },
    { stage: "workflow_evidence_sync", action: { kind: "sync_issue", companyId, issueId } },
    { stage: "issue_promotion", action: { kind: "promote_agent_queue", companyId, agentId } },
    { stage: "workflow_evidence_sync", action: { kind: "reevaluate_source" } },
  ]);
  const event = await db.transaction(tx => writeTerminalReleaseManifest(tx, manifest));
  await db.insert(workflowTransitionEvents).values({ companyId, missionId, workflowRunId,
    workflowStepRunId: sourceStepRunId, issueId, wakeupRequestId: null, heartbeatRunId,
    dispatchOwnerHeartbeatRunId: heartbeatRunId, executorOwnerId: "default", executionGeneration: 0,
    eventType: HEARTBEAT_ACTUAL_DRAIN_EVENT_TYPE, layer: "heartbeat",
    reason: "actual_adapter_settled_and_cleaned", reasonCode: "actual_drain_observed",
    idempotencyKey: `heartbeat-actual-drained:v1:${heartbeatRunId}:${manifest.source.identityDigest}`,
    payload: { schemaVersion: "workflow.heartbeat-actual-drain.v1", identity,
      actual: { outcome: "fulfilled", observedAt: now.toISOString() },
      cleanup: { runtimeServicesRelease: { called: true, succeeded: true },
        heartbeatSettlement: { called: true, succeeded: true },
        resources: { workspaceOperationsSettled: true, runtimeServicesStopped: true, missionRuntimeIdle: true } } } });
  return { companyId, agentId, issueId, sourceStepRunId, reworkStepRunId, deferredId, eventId: event.eventId };
}

/** Legacy-lane fixture: a live owner run on an issue that concurrently reached `done`. */
async function seedLegacyWorld() {
  const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
  const runId = randomUUID(), wakeId = randomUUID(), deferredId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "S151LegacyCo", issuePrefix: `U${randomUUID().slice(0, 5)}` });
  await db.insert(agents).values({ id: agentId, companyId, name: "s151-legacy-agent", status: "active",
    adapterType: "codex_local", adapterConfig: { cwd: root },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } });
  await db.insert(issues).values({ id: issueId, companyId, title: "s151 legacy issue", status: "done",
    assigneeAgentId: agentId });
  await db.insert(agentWakeupRequests).values({ id: wakeId, companyId, agentId, source: "assignment",
    triggerDetail: "system", reason: "issue_assigned", status: "claimed", runId: runId,
    issueId, payload: { issueId } });
  await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId,
    wakeupRequestId: wakeId, invocationSource: "assignment", triggerDetail: "system", status: "running",
    startedAt: new Date(), contextSnapshot: { issueId }, executionScopeKind: "issue_nonworkflow" });
  await db.insert(agentWakeupRequests).values({ id: deferredId, companyId, agentId, source: "assignment",
    triggerDetail: "manual", reason: "issue_execution_deferred", status: "deferred_issue_execution",
    issueId, payload: { issueId, [DEFERRED_WAKE_CONTEXT_KEY]: { issueId, wakeReason: "issue_commented" } } });
  await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, issueId));
  return { agentId, issueId, runId, deferredId };
}

describe("S1-51 deferred wake on a terminal issue (embedded PostgreSQL)", () => {
  it("a: drain lane terminal-fails a deferred issue_commented wake on a done issue", async () => {
    const w = await seedDrainWorld({ issueStatus: "done",
      deferred: { requestKind: null, stepRunId: "source", ctx: { wakeReason: "issue_commented" } } });
    expect(await drainRun()(w.eventId)).toEqual({ kind: "complete" });
    const wake = await readWake(w.deferredId);
    expect(wake.status).toBe("failed");
    expect(wake.error).toContain("Deferred wake rejected: issue terminal (status=done)");
    expect(await runsForWake(w.deferredId)).toHaveLength(0);
    expect((await readIssue(w.issueId)).status).toBe("done");
    expect((await readStep(w.sourceStepRunId)).status).toBe("completed");
  });

  it("b: legacy in-tx release via heartbeatService.cancelRun terminal-fails a deferred wake on a done issue", async () => {
    const w = await seedLegacyWorld();
    const cancelled = await heartbeatService(db).cancelRun(w.runId);
    expect(cancelled?.status).toBe("cancelled");
    const wake = await readWake(w.deferredId);
    expect(wake.status).toBe("failed");
    expect(wake.error).toContain("Deferred wake rejected: issue terminal (status=done)");
    expect(await runsForWake(w.deferredId)).toHaveLength(0);
    expect((await readIssue(w.issueId)).status).toBe("done");
    expect((await readIssue(w.issueId)).executionRunId).toBeNull();
  });

  it("c: deferred workflow_resume wake on a done issue still promotes and starts its step", async () => {
    const w = await seedDrainWorld({ issueStatus: "done", reworkStep: true,
      deferred: { requestKind: "workflow_resume", stepRunId: "rework",
        payload: { mutation: "workflow_resume" }, ctx: { wakeReason: "workflow_step_runnable" } } });
    await drainRun()(w.eventId);
    const wake = await readWake(w.deferredId);
    expect(wake.status).toBe("queued");
    expect(wake.reason).toBe("issue_execution_promoted");
    expect(wake.runId).not.toBeNull();
    expect(await runsForWake(w.deferredId)).toHaveLength(1);
    expect((await readIssue(w.issueId)).status).toBe("in_progress");
    expect((await readStep(w.reworkStepRunId!)).status).toBe("running");
    expect((await readStep(w.reworkStepRunId!)).startedAt).not.toBeNull();
  });

  it("d: a cancelled issue rejects even a deferred workflow_resume wake", async () => {
    const w = await seedDrainWorld({ issueStatus: "cancelled",
      deferred: { requestKind: "workflow_resume", stepRunId: "source",
        payload: { mutation: "workflow_resume" }, ctx: { wakeReason: "workflow_step_runnable" } } });
    // Only DB state is asserted here: after the guard terminal-fails the wake, the later
    // sync_issue obligation may legitimately hold on a cancelled issue (issue-state sync).
    await drainRun()(w.eventId);
    const wake = await readWake(w.deferredId);
    expect(wake.status).toBe("failed");
    expect(wake.error).toContain("Deferred wake rejected: issue terminal (status=cancelled)");
    expect(await runsForWake(w.deferredId)).toHaveLength(0);
    expect((await readIssue(w.issueId)).status).toBe("cancelled");
  });
});
