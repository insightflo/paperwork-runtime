// server/src/__tests__/coalesced-wake-payload-identity.integration.test.ts
//
// [S1-16] 병합(coalesce) 대기 wake 의 payload identity 계약.
//   문제: 대기 wake 에 incoming wake 가 병합될 때 payload 가 plain spread 로 덮어져
//   foreign workflowRunId 가 들어오고, 승격 시 enrichWakeContextSnapshot 가 그 값을
//   context 에 채워 claim 분류기(execution_attempt_scope_unproven)가 run 을 홀드한다.
//   (live: run dfd1d47b / wake 48e300cf, stale_queued 900s)
//   계약: payload 는 COALESCED_IMMUTABLE_IDENTITY_KEYS 에 대해서만 대기 wake 의 값을
//   유지(값이 없으면 없음 유지). 나머지 payload 키는 기존 동작(incoming 우선).
//   대상 병합 지점: deferred 분기(heartbeat-enqueue-wakeup.ts existingDeferred)와
//   queued 분기(existingQueuedWake). paused-agent 병합(quality/heartbeat-admission.ts)은
//   본 계약에서 명시적으로 제외(별도 등록 항목).
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings,
  issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  promoteDeferredWakeupRequest,
  promoteQueuedWakeupRequest as promoteQueuedRun,
  type HeartbeatFollowupPromotionDeps,
} from "../services/heartbeat-followup-promotion.js";
import { promoteQueuedWakeupRequest as promoteViaQueue, type HeartbeatFollowupQueueDeps } from "../services/heartbeat-followup-queue.js";
import { budgetService } from "../services/budgets.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat.js";
import { heartbeatService } from "../services/heartbeat.js";
import { claimQueuedRunWithRecoveryGuard } from "../services/heartbeat-recovery-guard.js";
import { createReplacementRootNotifications } from "../services/issue-assignment-wakeup.js";
import { enrichWakeContextSnapshot, mergeCoalescedPayloadSnapshot } from "../services/heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { ISSUE_RUN_START_STATUSES, PROMOTED_REJECT_ISSUE_STATUSES } from "../services/heartbeat-queue-lifecycle.js";

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: vi.fn() }),
  runningProcesses: new Map(),
}));

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
let root = "";

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("s1-16-wake-identity-");
  db = createDb(embedded.connectionString);
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  root = await mkdtemp(path.join(os.tmpdir(), "s1-16-wake-identity-"));
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await embedded?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
}, 60_000);

/** 실제 승격 deps — enrichWakeContextSnapshot 도 실제 구현을 쓴다(버그 경로 자체). */
const promotionDeps: HeartbeatFollowupPromotionDeps = {
  deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
  issueRunStartStatuses: ISSUE_RUN_START_STATUSES,
  enrichWakeContextSnapshot,
  resolveSessionBeforeForWakeup: async () => null,
};

function queueDeps(): HeartbeatFollowupQueueDeps {
  return {
    db, deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    promotedRejectIssueStatuses: PROMOTED_REJECT_ISSUE_STATUSES,
    enrichWakeContextSnapshot,
    isWorkflowStepResumeWake,
    getInvocationBlock: budgetService(db).getInvocationBlock,
    promote: (tx, input) => promoteQueuedRun(promotionDeps, tx, input),
  };
}

/** c5 opt-in claim 경로(production 이 run 을 홀드하는 바로 그 분류기)로 클레임한다. */
async function claimLikeProduction(run: typeof heartbeatRuns.$inferSelect) {
  return claimQueuedRunWithRecoveryGuard({
    db,
    sharedAdmission: {
      ownerRuntime: {} as never,
      outerNotifications: createReplacementRootNotifications(),
      resolutionMap: new Map<string, unknown>(),
      bindResolutionMap: () => {},
      driftBudget: { corrections: 0 },
    },
    cancelRun: async () => {},
    recordQueueTransitionEvent: async () => {},
    publishLiveEvent: () => {},
    setWakeupStatus: async () => {},
  }, run);
}

async function wakeRow(wakeId: string) {
  const [row] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
  return row!;
}

async function waitingWakeRow(agentId: string, status: string) {
  const [row] = await db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, (await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, agentId)))[0]!.companyId),
    eq(agentWakeupRequests.agentId, agentId),
    eq(agentWakeupRequests.status, status),
    sql`${agentWakeupRequests.runId} is null`,
  ));
  return row ?? null;
}

async function seedBase() {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "S1-16 Co", issuePrefix: companyId.slice(0, 8) });
  await db.insert(agents).values({ id: agentId, companyId, name: "Oversight Owner", status: "active", role: "engineer",
    adapterType: "codex_local", adapterConfig: { cwd: root }, runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
  await db.insert(missions).values({ id: missionId, companyId, title: "S1-16 mission", ownerAgentId: agentId, status: "active" });
  await db.insert(issues).values({ id: issueId, companyId, missionId, assigneeAgentId: agentId,
    title: "[OVERSIGHT] s1-16", status: "todo", originKind: "mission_main_executor_oversight" });
  return { companyId, agentId, missionId, issueId };
}

/** closeout wake 가 실제로 참조하는 workflow run (미션 소속, terminal). */
async function seedWorkflowRun(companyId: string, missionId: string, label: string) {
  const workflowId = randomUUID(), runId = randomUUID();
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: `s1-16-wf-${label}`, stepsJson: [] });
  await db.insert(workflowRuns).values({ id: runId, companyId, missionId, workflowId, status: "failed", input: {}, triggeredBy: "test" });
  return { workflowId, runId };
}

/** 같은 미션의 in-flight run — wake 가 [B] 미션 중복 경로로 대기하게 만든다. */
async function insertMissionBlockerRun(companyId: string, agentId: string, missionId: string) {
  const id = randomUUID();
  await db.insert(heartbeatRuns).values({ id, companyId, agentId, issueId: null, invocationSource: "timer",
    triggerDetail: "system", status: "running", startedAt: new Date(), wakeupRequestId: null,
    contextSnapshot: { missionId, source: "timer" } });
  return id;
}

async function finishRun(runId: string, status = "succeeded") {
  await db.update(heartbeatRuns).set({ status, finishedAt: new Date(), updatedAt: new Date() })
    .where(eq(heartbeatRuns.id, runId));
}

const closeoutWake = (input: { missionId: string; issueId: string; workflowRunId: string }) => ({
  source: "assignment" as const, triggerDetail: "system", reason: "mission_terminal_run_closeout",
  idempotencyKey: `mission-terminal-closeout:${input.missionId}:${input.workflowRunId}`,
  payload: {
    issueId: input.issueId, missionId: input.missionId, mutation: "mission_terminal_run_closeout",
    workflowRunId: input.workflowRunId, runStatus: "failed", planUnitKey: `unit:${input.workflowRunId}`,
    hint: "Execution unit reached a terminal status while the mission is still active. Reconcile the mission.",
  },
  requestedByActorType: "system" as const, requestedByActorId: "mission-owner-supervision-monitor",
  contextSnapshot: {
    missionId: input.missionId, source: "mission_supervision_closeout",
    workflowRunId: input.workflowRunId, runStatus: "failed", planUnitKey: `unit:${input.workflowRunId}`,
  },
});

const oversightWake = (input: { missionId: string; issueId: string }) => ({
  source: "assignment" as const, triggerDetail: "system", reason: "mission_oversight_failure",
  idempotencyKey: `mission-oversight-failure:${input.missionId}:evt-1`,
  payload: {
    issueId: input.issueId, missionId: input.missionId, mutation: "mission_oversight_failure",
    failureEntities: [{ kind: "run", id: randomUUID(), status: "failed", version: 1 }],
    hint: "Mission failure detected: take an explicit owner decision.",
  },
  requestedByActorType: "system" as const, requestedByActorId: "mission-oversight-failure-lane",
  contextSnapshot: {
    issueId: input.issueId, missionId: input.missionId, source: "mission_oversight_failure",
    state: "FAILURE_OR_RECOVERY_NEEDED", reasonCode: "failure_event_present",
  },
});

describe("S1-16 coalesced wake payload identity (real enqueue + promotion + claim)", () => {
  it("a: queued waiting oversight wake absorbs a closeout wake with a workflow run: no foreign run in payload or context, claimed and started; closeout hint/runStatus/planUnitKey survive", async () => {
    const w = await seedBase();
    const { runId: foreignWorkflowRunId } = await seedWorkflowRun(w.companyId, w.missionId, "closeout");
    const blocker = await insertMissionBlockerRun(w.companyId, w.agentId, w.missionId);
    const svc = heartbeatService(db);

    // 1) oversight failure wake waits in the queue behind the in-flight mission run ([B]).
    expect(await svc.wakeup(w.agentId, oversightWake(w))).toBeNull();
    const waiting = await waitingWakeRow(w.agentId, "queued");
    expect(waiting).toMatchObject({ status: "queued", runId: null, workflowRunId: null, workflowStepRunId: null, coalescedCount: 0 });
    expect(Object.hasOwn(waiting!.payload as object, "workflowRunId")).toBe(false);

    // 2) the closeout wake (foreign workflow run) merges into the waiting wake.
    expect(await svc.wakeup(w.agentId, closeoutWake({ missionId: w.missionId, issueId: w.issueId, workflowRunId: foreignWorkflowRunId }))).toBeNull();
    const merged = await wakeRow(waiting!.id);
    expect(merged.coalescedCount).toBe(1);
    expect(merged.workflowRunId).toBeNull(); // wake column keeps the waiting wake's identity (columns are never merged)
    // [contract] payload keeps the waiting wake's identity: no foreign workflow run.
    const mergedPayload = merged.payload as Record<string, unknown>;
    expect(Object.hasOwn(mergedPayload, "workflowRunId")).toBe(false);
    // [contract] non-identity keys keep today's behaviour: incoming closeout values win.
    expect(mergedPayload).toMatchObject({
      mutation: "mission_terminal_run_closeout", runStatus: "failed",
      planUnitKey: `unit:${foreignWorkflowRunId}`,
      hint: "Execution unit reached a terminal status while the mission is still active. Reconcile the mission.",
    });

    // 3) the mission run finishes; the waiting wake is promoted into a run.
    await finishRun(blocker);
    const [agentRow] = await db.select().from(agents).where(eq(agents.id, w.agentId));
    const promoted = await promoteViaQueue(queueDeps(), agentRow!, waiting!.id);
    expect(promoted).toMatchObject({ status: "queued", agentId: w.agentId, issueId: w.issueId });
    const promotedContext = promoted!.contextSnapshot as Record<string, unknown>;
    expect(Object.hasOwn(promotedContext, "workflowRunId")).toBe(false); // enrich had nothing foreign to fill
    const afterPromotion = await wakeRow(waiting!.id);
    expect(afterPromotion).toMatchObject({ runId: promoted!.id, status: "queued" });
    expect(Object.hasOwn(afterPromotion.payload as object, "workflowRunId")).toBe(false);

    // 4) production claim path (c5 opt-in): the run is claimed and started, not held.
    const outcome = await claimLikeProduction(promoted!);
    expect(outcome).toMatchObject({ kind: "claimed" });
    expect(outcome.kind === "claimed" ? outcome.run.status : null).toBe("running");
    const [claimedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, promoted!.id));
    expect(claimedRun!.status).toBe("running");
  }, 60_000);

  it("b: deferred waiting oversight wake absorbs a closeout wake through issue_execution_deferred: promoted reason issue_execution_promoted, no foreign run, claimed", async () => {
    const w = await seedBase();
    const { runId: foreignWorkflowRunId } = await seedWorkflowRun(w.companyId, w.missionId, "closeout");
    // Direct-merge avoidance: the issue is executed by a different agent's running run,
    // so the incoming wakes take the deferred branch instead of the coalesced-into-run branch.
    const otherAgentId = randomUUID();
    await db.insert(agents).values({ id: otherAgentId, companyId: w.companyId, name: "Step Executor", status: "active",
      role: "engineer", adapterType: "codex_local", adapterConfig: { cwd: root }, runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    const otherRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: otherRunId, companyId: w.companyId, agentId: otherAgentId, issueId: w.issueId,
      invocationSource: "assignment", triggerDetail: "system", status: "running", startedAt: new Date(), wakeupRequestId: null });
    await db.update(issues).set({ executionRunId: otherRunId, executionAgentNameKey: "Step Executor", executionLockedAt: new Date() })
      .where(eq(issues.id, w.issueId));
    const svc = heartbeatService(db);

    // 1) oversight failure wake is deferred behind the other agent's run.
    expect(await svc.wakeup(w.agentId, oversightWake(w))).toBeNull();
    const deferred = await waitingWakeRow(w.agentId, "deferred_issue_execution");
    expect(deferred).toMatchObject({ status: "deferred_issue_execution", runId: null, workflowRunId: null, coalescedCount: 0 });
    expect(Object.hasOwn(deferred!.payload as object, "workflowRunId")).toBe(false);

    // 2) the closeout wake merges into the deferred waiting wake.
    expect(await svc.wakeup(w.agentId, closeoutWake({ missionId: w.missionId, issueId: w.issueId, workflowRunId: foreignWorkflowRunId }))).toBeNull();
    const merged = await wakeRow(deferred!.id);
    expect(merged.coalescedCount).toBe(1);
    expect(merged.status).toBe("deferred_issue_execution");
    const mergedPayload = merged.payload as Record<string, unknown>;
    expect(Object.hasOwn(mergedPayload, "workflowRunId")).toBe(false);
    expect(mergedPayload).toMatchObject({
      mutation: "mission_terminal_run_closeout", runStatus: "failed",
      planUnitKey: `unit:${foreignWorkflowRunId}`,
      hint: "Execution unit reached a terminal status while the mission is still active. Reconcile the mission.",
    });

    // 3) the foreign execution finishes; the deferred wake is promoted (reason becomes issue_execution_promoted).
    await finishRun(otherRunId);
    await db.update(issues).set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null })
      .where(eq(issues.id, w.issueId));
    const [ownerAgent] = await db.select().from(agents).where(eq(agents.id, w.agentId));
    const [issueRow] = await db.select().from(issues).where(eq(issues.id, w.issueId));
    const promoted = await db.transaction(tx =>
      promoteDeferredWakeupRequest(promotionDeps, tx, { deferred: merged, deferredAgent: ownerAgent!, issue: issueRow! }));
    expect(promoted).toMatchObject({ status: "queued", agentId: w.agentId, issueId: w.issueId });
    const promotedContext = promoted.contextSnapshot as Record<string, unknown>;
    expect(Object.hasOwn(promotedContext, "workflowRunId")).toBe(false);
    const afterPromotion = await wakeRow(merged.id);
    expect(afterPromotion).toMatchObject({ runId: promoted.id, status: "queued", reason: "issue_execution_promoted" });
    expect(Object.hasOwn(afterPromotion.payload as object, "workflowRunId")).toBe(false);

    // 4) production claim path: claimed and started.
    const outcome = await claimLikeProduction(promoted);
    expect(outcome).toMatchObject({ kind: "claimed" });
    const [claimedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, promoted.id));
    expect(claimedRun!.status).toBe("running");
  }, 60_000);

  it("c: reverse — a waiting workflow step wake absorbs a wake without a workflow run: keeps its own run, step and generation and is claimed as workflow execution", async () => {
    const w = await seedBase();
    const own = await seedWorkflowRun(w.companyId, w.missionId, "step");
    // the step's workflow run is live (the closeout-style "failed" status is only for foreign runs)
    await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, own.runId));
    const stepId = "action-4", stepRunId = randomUUID();
    const [agentRow] = await db.select().from(agents).where(eq(agents.id, w.agentId));
    await db.update(issues).set({ originKind: "workflow_execution", originRunId: own.runId })
      .where(eq(issues.id, w.issueId));
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: own.runId, stepId, issueId: w.issueId,
      status: "pending", executionGeneration: 3, retryCount: 0, iterationIndex: 0, metadata: {} });
    const blocker = await insertMissionBlockerRun(w.companyId, w.agentId, w.missionId);
    const svc = heartbeatService(db);

    // 1) the workflow step wake waits in the queue behind the in-flight mission run ([B]).
    expect(await svc.wakeup(w.agentId, {
      source: "assignment", triggerDetail: "system", reason: "workflow_step_runnable",
      payload: { issueId: w.issueId, missionId: w.missionId, mutation: "workflow_resume",
        workflowRunId: own.runId, workflowDefinitionId: own.workflowId, stepId, workflowStepRunId: stepRunId },
      contextSnapshot: { issueId: w.issueId, taskId: w.issueId, missionId: w.missionId,
        workflowRunId: own.runId, workflowDefinitionId: own.workflowId, workflowStepRunId: stepRunId,
        workflowStepId: stepId, stepId, source: "workflow.resume", wakeReason: "workflow_step_runnable" },
      requestedByActorType: "system", requestedByActorId: `workflow:${own.workflowId}`,
    })).toBeNull();
    const waiting = await waitingWakeRow(w.agentId, "queued");
    expect(waiting).toMatchObject({ status: "queued", runId: null,
      workflowRunId: own.runId, workflowStepRunId: stepRunId, workflowExecutionGeneration: 3, coalescedCount: 0 });

    // 2) an issue-status wake without any workflow run merges into it. (A wake carrying
    //    another workflow run for this issue is rejected at enqueue with
    //    heartbeat_workflow_scope_mismatch before any merge can happen — the issue is
    //    already bound to its own step run — so "without" is the reachable variant.)
    expect(await svc.wakeup(w.agentId, {
      source: "automation", triggerDetail: "issue-board", reason: "issue_status_changed",
      payload: { issueId: w.issueId, missionId: w.missionId, mutation: "issue_status_changed", note: "status changed to in_progress" },
      contextSnapshot: { issueId: w.issueId, missionId: w.missionId, source: "issue", wakeReason: "issue_status_changed" },
      requestedByActorType: "system", requestedByActorId: "issue-sync",
    })).toBeNull();
    const merged = await wakeRow(waiting!.id);
    expect(merged.coalescedCount).toBe(1);
    // [contract] the waiting step wake keeps its own run, step and generation in payload and columns.
    expect(merged).toMatchObject({ workflowRunId: own.runId, workflowStepRunId: stepRunId, workflowExecutionGeneration: 3 });
    const mergedPayload = merged.payload as Record<string, unknown>;
    expect(mergedPayload.workflowRunId).toBe(own.runId);
    expect(mergedPayload.workflowStepRunId).toBe(stepRunId);
    expect(mergedPayload.stepId).toBe(stepId);
    expect(mergedPayload).toMatchObject({ note: "status changed to in_progress" });

    // 3) promotion keeps the step wake's own identity in the run context.
    await finishRun(blocker);
    const promoted = await promoteViaQueue(queueDeps(), agentRow!, waiting!.id);
    expect(promoted).toMatchObject({ status: "queued", issueId: w.issueId, agentId: w.agentId });
    expect(promoted!.contextSnapshot).toMatchObject({ workflowRunId: own.runId, workflowStepRunId: stepRunId });
    const step = (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId)))[0]!;
    expect(step.status).toBe("running"); // promoted step wake starts its issue and step

    // 4) claimed as workflow execution on the production claim path.
    const outcome = await claimLikeProduction(promoted!);
    expect(outcome).toMatchObject({ kind: "claimed" });
    const [claimedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, promoted!.id));
    expect(claimedRun!).toMatchObject({ status: "running", workflowStepRunId: stepRunId, workflowExecutionGeneration: 3 });
  }, 60_000);

  it("unit: mergeCoalescedPayloadSnapshot keeps the waiting wake's identity keys (present or absent) and lets every other key take the incoming value", () => {
    const ownRun = randomUUID(), ownStep = randomUUID(), foreignRun = randomUUID(), foreignStep = randomUUID();
    const issueA = randomUUID(), missionA = randomUUID();

    const kept = mergeCoalescedPayloadSnapshot(
      { workflowRunId: ownRun, workflowStepRunId: ownStep, workflowExecutionGeneration: 2, issueId: issueA, missionId: missionA, note: "old" },
      { workflowRunId: foreignRun, workflowStepRunId: foreignStep, workflowExecutionGeneration: 9, issueId: randomUUID(), missionId: randomUUID(), note: "new", runStatus: "failed" },
    );
    expect(kept).toMatchObject({ workflowRunId: ownRun, workflowStepRunId: ownStep, workflowExecutionGeneration: 2,
      issueId: issueA, missionId: missionA, note: "new", runStatus: "failed" });

    const absent = mergeCoalescedPayloadSnapshot(
      { issueId: issueA, note: "old" },
      { workflowRunId: foreignRun, workflowStepRunId: foreignStep, workflowExecutionGeneration: 9, missionId: randomUUID(), note: "new" },
    );
    expect(Object.hasOwn(absent, "workflowRunId")).toBe(false);
    expect(Object.hasOwn(absent, "workflowStepRunId")).toBe(false);
    expect(Object.hasOwn(absent, "workflowExecutionGeneration")).toBe(false);
    expect(absent).toMatchObject({ issueId: issueA, note: "new" });

    // sourceStepId/sourceIssueId are NOT identity keys: the incoming value wins, exactly like the context merge.
    const sources = mergeCoalescedPayloadSnapshot(
      { issueId: issueA, sourceStepId: "build", sourceIssueId: "ISSUE-1" },
      { issueId: issueA, sourceStepId: "qa", sourceIssueId: "ISSUE-2", hint: "in" },
    );
    expect(sources).toMatchObject({ sourceStepId: "qa", sourceIssueId: "ISSUE-2", hint: "in" });

    // null-ish incoming payload behaves like the old spread of nothing.
    expect(mergeCoalescedPayloadSnapshot({ issueId: issueA }, null)).toEqual({ issueId: issueA });
    expect(mergeCoalescedPayloadSnapshot(null, { note: "only-incoming" })).toEqual({ note: "only-incoming" });
    expect(mergeCoalescedPayloadSnapshot("not-an-object", { note: "in" })).toEqual({ note: "in" });
  });
});
