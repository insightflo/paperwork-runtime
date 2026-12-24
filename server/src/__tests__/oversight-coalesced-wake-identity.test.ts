// server/src/__tests__/oversight-coalesced-wake-identity.test.ts
//
// [S1-16] 병합 대기 wake payload identity — 실제 enqueue·승격·클레임 pass 경로.
//   대기(queued/deferred) wake 에 closeout wake 가 병합되어도 foreign workflow 실행
//   identity가 payload·context·run 에 남지 않고 클레임까지 이어지는지, 그리고 같은
//   에이전트의 다른 run이 같은 pass에서 여전히 시작되는지(acceptance a/b/c/e)를 본다.
//   컨텍스트는 continue 대상이 아니고 어느 것도 자연어를 실행 권한으로 쓰지 않는다.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { DEFERRED_WAKE_CONTEXT_KEY, heartbeatService } from "../services/heartbeat.js";
import { enrichWakeContextSnapshot, mergeCoalescedContextSnapshot } from "../services/heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import {
  promoteQueuedWakeupRequest as runWakePromotion,
  type HeartbeatFollowupPromotionDeps,
} from "../services/heartbeat-followup-promotion.js";
import { promoteStoredDeferredWakes } from "../services/heartbeat-stored-recovery-admission.js";
import type { HeartbeatFollowupQueueDeps } from "../services/heartbeat-followup-queue.js";
import { claimHoldReasonCode, createHeartbeatQueueClaim, recordClaimHoldForOutcome } from "../services/heartbeat-queue-claim.js";
import { recordHeartbeatQueueTransitionEvent } from "../services/heartbeat-queue-lifecycle.js";
import type { QaFileOwnerRuntime } from "../services/workflow/control-flow/qa-remediation-runtime.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: vi.fn() }),
  runningProcesses: new Map(),
}));

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("s1-16-coalesced-");
  db = createDb(embedded.connectionString);
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await embedded?.cleanup();
});

beforeEach(() => {
  globalUsageLimitGate.clear();
  globalProviderPacingTracker.clear();
});

type Base = Awaited<ReturnType<typeof seedBase>>;

async function seedBase() {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const blockerIssueId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "S1-16 Co",
    issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  const [agent] = await db.insert(agents).values({
    id: agentId,
    companyId,
    name: `Runner ${companyId.slice(0, 6)}`,
    status: "active",
    role: "engineer",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } },
    permissions: {},
  }).returning();
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId: agentId,
    title: "Oversight mission",
    status: "active",
  });
  await db.insert(issues).values([
    { id: issueId, companyId, missionId, title: "Oversight issue", status: "todo", assigneeAgentId: agentId },
    { id: blockerIssueId, companyId, missionId, title: "Blocker issue", status: "in_progress", assigneeAgentId: agentId },
  ]);
  return { companyId, agentId, agent: agent!, missionId, issueId, blockerIssueId };
}

async function insertRunningBlocker(base: Base, options: { sameIssue?: boolean } = {}) {
  const issueId = options.sameIssue ? base.issueId : base.blockerIssueId;
  const id = randomUUID();
  await db.insert(heartbeatRuns).values({
    id,
    companyId: base.companyId,
    agentId: base.agentId,
    issueId,
    invocationSource: "assignment",
    triggerDetail: "system",
    status: "running",
    contextSnapshot: { issueId, missionId: base.missionId },
    startedAt: new Date(),
    updatedAt: new Date(),
  });
  await db.update(issues).set({
    executionRunId: id,
    checkoutRunId: id,
    executionAgentNameKey: null,
    executionLockedAt: new Date(),
  }).where(eq(issues.id, issueId));
  return id;
}

async function finishBlocker(base: Base, blockerRunId: string, issueId: string) {
  await db.update(heartbeatRuns).set({
    status: "succeeded",
    finishedAt: new Date(),
    updatedAt: new Date(),
  }).where(eq(heartbeatRuns.id, blockerRunId));
  await db.update(issues).set({
    status: "todo",
    executionRunId: null,
    checkoutRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
  }).where(and(eq(issues.id, issueId), eq(issues.companyId, base.companyId)));
}

function oversightWake(base: Base, options: { commentId?: string } = {}) {
  return {
    source: "automation" as const,
    triggerDetail: "system" as const,
    reason: "mission_oversight_failure",
    idempotencyKey: `oversight-failure:${base.missionId}:${randomUUID()}`,
    payload: {
      kind: "mission_oversight_failure",
      issueId: base.issueId,
      missionId: base.missionId,
      ...(options.commentId ? { commentId: options.commentId } : {}),
    },
    contextSnapshot: {
      issueId: base.issueId,
      missionId: base.missionId,
      source: "mission_oversight_failure",
    },
    requestedByActorType: "system" as const,
  };
}

function closeoutWake(base: Base, workflowRunId: string, options: { commentId?: string } = {}) {
  const planUnitKey = `native_workflow_run:${workflowRunId}`;
  return {
    source: "assignment" as const,
    triggerDetail: "system" as const,
    reason: "mission_terminal_run_closeout",
    idempotencyKey: `mission-terminal-closeout:${base.missionId}:${workflowRunId}:fingerprint:1`,
    payload: {
      issueId: base.issueId,
      missionId: base.missionId,
      mutation: "mission_terminal_run_closeout",
      workflowRunId,
      runStatus: "failed",
      planUnitKey,
      hint: "Reconcile the terminal execution unit with the mission plan.",
      ...(options.commentId ? { commentId: options.commentId } : {}),
    },
    contextSnapshot: {
      missionId: base.missionId,
      source: "mission_supervision_closeout",
      workflowRunId,
      runStatus: "failed",
      planUnitKey,
    },
    requestedByActorType: "system" as const,
    requestedByActorId: "mission-owner-supervision-monitor",
  };
}

async function onlyWake(base: Base) {
  const rows = await db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, base.companyId),
    eq(agentWakeupRequests.issueId, base.issueId),
  ));
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function readRun(runId: string) {
  const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  return row!;
}

function makeClaimer(base: Base, options: {
  executed?: string[];
  recordEvent?: Parameters<typeof createHeartbeatQueueClaim>[0]["recordQueueTransitionEvent"];
  claimDb?: Db;
  withoutC5OwnerRuntime?: boolean;
} = {}) {
  const claimDb = options.claimDb ?? db;
  const executed = options.executed ?? [];
  const promotionDeps: HeartbeatFollowupPromotionDeps = {
    deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    issueRunStartStatuses: ["backlog", "todo", "in_progress", "blocked"],
    enrichWakeContextSnapshot,
    resolveSessionBeforeForWakeup: async () => null,
  };
  const followupQueueDeps: HeartbeatFollowupQueueDeps = {
    db,
    deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    promotedRejectIssueStatuses: new Set(["done", "cancelled"]),
    enrichWakeContextSnapshot,
    isWorkflowStepResumeWake,
    getInvocationBlock: async () => null,
    promote: (tx, input) => runWakePromotion(promotionDeps, tx, input),
    promoteDeferredOwner: (owner, limit, readWindow) =>
      promoteStoredDeferredWakes(db, promotionDeps, owner, limit, isWorkflowStepResumeWake, readWindow),
  };
  const claimer = createHeartbeatQueueClaim({
    db: claimDb,
    c5OwnerRuntime: options.withoutC5OwnerRuntime ? undefined : {} as QaFileOwnerRuntime,
    getAgent: async (agentId) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0] ?? null,
    countRunningRunsForAgent: async (agentId) => (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running")))).length,
    cancelRun: async (runId, reason) => {
      await db.update(heartbeatRuns).set({
        status: "cancelled",
        error: reason,
        finishedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "queued")));
    },
    setWakeupStatus: async (wakeupRequestId, status, patch) => {
      if (!wakeupRequestId) return;
      await db.update(agentWakeupRequests).set({ status, ...(patch ?? {}) })
        .where(eq(agentWakeupRequests.id, wakeupRequestId));
    },
    recordQueueTransitionEvent: options.recordEvent ?? ((event) => recordHeartbeatQueueTransitionEvent(db, event)),
    getExecuteRun: () => async (runId) => { executed.push(runId); },
    getResumeQueuedRuns: () => async () => {},
    getDrainC5RootNotifications: () => async () => {},
    getFollowupQueueDeps: () => followupQueueDeps,
  });
  return { claimer, executed };
}

async function seedWorkflowStep(base: Base, options: { stepId?: string; generation?: number } = {}) {
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  const workflowStepRunId = randomUUID();
  const stepId = options.stepId ?? "build";
  const generation = options.generation ?? 3;
  await db.insert(workflowDefinitions).values({
    id: workflowId,
    companyId: base.companyId,
    name: `wf-${workflowId.slice(0, 8)}`,
    stepsJson: [{ id: stepId, name: "Build", type: "agent", agentId: base.agentId, dependencies: [] }],
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId,
    companyId: base.companyId,
    missionId: base.missionId,
    workflowId,
    status: "running",
    input: {},
    triggeredBy: base.agentId,
  });
  await db.insert(workflowStepRuns).values({
    id: workflowStepRunId,
    workflowRunId,
    stepId,
    issueId: base.issueId,
    status: "pending",
    executionGeneration: generation,
    retryCount: 0,
    iterationIndex: 0,
  });
  return { workflowId, workflowRunId, workflowStepRunId, stepId, generation };
}


async function seedCloseoutWorkflow(base: Base) {
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  await db.insert(workflowDefinitions).values({
    id: workflowId,
    companyId: base.companyId,
    name: `closeout-wf-${workflowId.slice(0, 8)}`,
    stepsJson: [{ id: "build", name: "Build", type: "agent", agentId: base.agentId, dependencies: [] }],
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId,
    companyId: base.companyId,
    missionId: base.missionId,
    workflowId,
    status: "failed",
    input: {},
    triggeredBy: base.agentId,
  });
  await db.insert(workflowStepRuns).values({
    id: randomUUID(),
    workflowRunId,
    stepId: "build",
    issueId: base.blockerIssueId,
    status: "failed",
    executionGeneration: 0,
    retryCount: 0,
    iterationIndex: 0,
  });
  return { workflowId, workflowRunId };
}

function workflowStepWake(base: Base, wf: Awaited<ReturnType<typeof seedWorkflowStep>>) {
  return {
    source: "assignment" as const,
    triggerDetail: "system" as const,
    reason: "workflow_step_runnable",
    idempotencyKey: null,
    payload: {
      issueId: base.issueId,
      missionId: base.missionId,
      mutation: "workflow_resume",
      workflowRunId: wf.workflowRunId,
      workflowStepRunId: wf.workflowStepRunId,
      workflowExecutionGeneration: wf.generation,
    },
    contextSnapshot: {
      issueId: base.issueId,
      missionId: base.missionId,
      source: "workflow_step",
      workflowRunId: wf.workflowRunId,
      workflowStepRunId: wf.workflowStepRunId,
      workflowExecutionGeneration: wf.generation,
    },
    requestedByActorType: "system" as const,
    requestedByActorId: "workflow:test",
  };
}


async function seedHeldRun(base: Base, foreignWorkflowRunId: string) {
  const wakeupRequestId = randomUUID();
  const runId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: wakeupRequestId,
    companyId: base.companyId,
    agentId: base.agentId,
    issueId: base.issueId,
    missionId: base.missionId,
    source: "automation",
    triggerDetail: "system",
    reason: "mission_oversight_failure",
    requestKind: "mission_oversight_failure",
    status: "queued",
    payload: { issueId: base.issueId, missionId: base.missionId },
  });
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId: base.companyId,
    agentId: base.agentId,
    issueId: base.issueId,
    wakeupRequestId,
    invocationSource: "automation",
    triggerDetail: "system",
    status: "queued",
    contextSnapshot: {
      issueId: base.issueId,
      missionId: base.missionId,
      workflowRunId: foreignWorkflowRunId,
    },
  });
  await db.update(agentWakeupRequests).set({ runId }).where(eq(agentWakeupRequests.id, wakeupRequestId));
  return { wakeupRequestId, runId };
}

async function claimHoldEvents(runId: string) {
  return db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.heartbeatRunId, runId),
    eq(workflowTransitionEvents.eventType, "queue_claim_held"),
  ));
}

describe("S1-16 coalesced wake payload identity", () => {
  it("a: a queued oversight wake absorbs a closeout wake without inheriting its workflow run, then claims", async () => {
    const base = await seedBase();
    const blocker = await insertRunningBlocker(base);
    const { workflowRunId: foreignWorkflowRunId } = await seedCloseoutWorkflow(base);

    await heartbeatService(db).wakeup(base.agentId, oversightWake(base));
    const waiting = await onlyWake(base);
    expect(waiting.status).toBe("queued");
    expect(waiting.runId).toBeNull();

    await heartbeatService(db).wakeup(base.agentId, closeoutWake(base, foreignWorkflowRunId));
    const merged = await onlyWake(base);
    expect(merged.id).toBe(waiting.id);
    const payload = merged.payload as Record<string, unknown>;
    const nested = payload[DEFERRED_WAKE_CONTEXT_KEY] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("workflowRunId");
    expect(payload).not.toHaveProperty("workflowStepRunId");
    expect(payload).not.toHaveProperty("workflowExecutionGeneration");
    expect(payload).toMatchObject({
      runStatus: "failed",
      planUnitKey: `native_workflow_run:${foreignWorkflowRunId}`,
      hint: expect.stringContaining("Reconcile"),
    });
    expect(nested).not.toHaveProperty("workflowRunId");
    expect(merged.workflowRunId).toBeNull();
    expect(merged.workflowStepRunId).toBeNull();

    await finishBlocker(base, blocker, base.blockerIssueId);
    const { claimer, executed } = makeClaimer(base);
    await claimer.startNextQueuedRunForAgent(base.agentId);

    const run = await readRun((await onlyWake(base)).runId!);
    const context = run.contextSnapshot as Record<string, unknown>;
    expect(context).not.toHaveProperty("workflowRunId");
    expect(run.status).toBe("running");
    expect(executed).toContain(run.id);
  });

  it("b: the deferred branch keeps the waiting oversight identity and is promoted as issue_execution_promoted", async () => {
    const base = await seedBase();
    const blocker = await insertRunningBlocker(base, { sameIssue: true });
    const { workflowRunId: foreignWorkflowRunId } = await seedCloseoutWorkflow(base);
    const firstComment = randomUUID();
    const secondComment = randomUUID();

    await heartbeatService(db).wakeup(base.agentId, oversightWake(base, { commentId: firstComment }));
    const waiting = await onlyWake(base);
    expect(waiting.status).toBe("deferred_issue_execution");
    expect(waiting.runId).toBeNull();

    await heartbeatService(db).wakeup(base.agentId, closeoutWake(base, foreignWorkflowRunId, { commentId: secondComment }));
    const merged = await onlyWake(base);
    expect(merged.id).toBe(waiting.id);
    expect(merged.status).toBe("deferred_issue_execution");
    const payload = merged.payload as Record<string, unknown>;
    const nested = payload[DEFERRED_WAKE_CONTEXT_KEY] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("workflowRunId");
    expect(payload).not.toHaveProperty("workflowStepRunId");
    expect(payload).not.toHaveProperty("workflowExecutionGeneration");
    expect(payload).toMatchObject({ runStatus: "failed", planUnitKey: `native_workflow_run:${foreignWorkflowRunId}` });
    expect(nested).not.toHaveProperty("workflowRunId");
    expect(merged.workflowRunId).toBeNull();

    await finishBlocker(base, blocker, base.issueId);
    const { claimer, executed } = makeClaimer(base);
    await claimer.startNextQueuedRunForAgent(base.agentId);

    const promoted = await onlyWake(base);
    expect(promoted.reason).toBe("issue_execution_promoted");
    expect(promoted.runId).toBeTruthy();
    const run = await readRun(promoted.runId!);
    const context = run.contextSnapshot as Record<string, unknown>;
    expect(context).not.toHaveProperty("workflowRunId");
    expect(run.status).toBe("running");
    expect(executed).toContain(run.id);
  });

  it("c: a waiting workflow step wake keeps its own run, step and generation through a real merge and claim", async () => {
    const base = await seedBase();
    const wf = await seedWorkflowStep(base, { generation: 3 });
    const blocker = await insertRunningBlocker(base);

    await heartbeatService(db).wakeup(base.agentId, workflowStepWake(base, wf));
    const waiting = await onlyWake(base);
    expect(waiting.status).toBe("queued");
    expect(waiting.runId).toBeNull();

    await heartbeatService(db).wakeup(base.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      idempotencyKey: `comment:${randomUUID()}`,
      payload: { issueId: base.issueId, missionId: base.missionId, mutation: "issue_commented" },
      contextSnapshot: { issueId: base.issueId, missionId: base.missionId, source: "assignment" },
    });
    const merged = await onlyWake(base);
    expect(merged.id).toBe(waiting.id);
    expect(merged.payload).toMatchObject({
      workflowRunId: wf.workflowRunId,
      workflowStepRunId: wf.workflowStepRunId,
      workflowExecutionGeneration: wf.generation,
    });
    const nested = (merged.payload as Record<string, unknown>)[DEFERRED_WAKE_CONTEXT_KEY] as Record<string, unknown>;
    expect(nested).toMatchObject({
      workflowRunId: wf.workflowRunId,
      workflowStepRunId: wf.workflowStepRunId,
      workflowExecutionGeneration: wf.generation,
    });

    await finishBlocker(base, blocker, base.blockerIssueId);
    const { claimer, executed } = makeClaimer(base);
    await claimer.startNextQueuedRunForAgent(base.agentId);

    const promoted = await onlyWake(base);
    expect(promoted.runId).toBeTruthy();
    const run = await readRun(promoted.runId!);
    expect(run.status).toBe("running");
    expect(run.workflowStepRunId).toBe(wf.workflowStepRunId);
    expect(run.workflowExecutionGeneration).toBe(wf.generation);
    expect(run.contextSnapshot).toMatchObject({
      workflowRunId: wf.workflowRunId,
      workflowStepRunId: wf.workflowStepRunId,
      workflowExecutionGeneration: wf.generation,
    });
    expect(executed).toContain(run.id);
  });

  it("e: a held run does not stop another run of the same agent in the same pass", async () => {
    const base = await seedBase();
    const { workflowRunId: foreignWorkflowRunId } = await seedCloseoutWorkflow(base);
    const blocker = await insertRunningBlocker(base);

    await heartbeatService(db).wakeup(base.agentId, oversightWake(base));
    await heartbeatService(db).wakeup(base.agentId, closeoutWake(base, foreignWorkflowRunId));
    await finishBlocker(base, blocker, base.blockerIssueId);

    const otherIssueId = randomUUID();
    await db.insert(issues).values({
      id: otherIssueId,
      companyId: base.companyId,
      missionId: base.missionId,
      title: "Other issue",
      status: "todo",
      assigneeAgentId: base.agentId,
    });
    const otherRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId: base.companyId,
      agentId: base.agentId,
      issueId: otherIssueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: { issueId: otherIssueId, missionId: base.missionId },
    });

    const { claimer, executed } = makeClaimer(base);
    await claimer.startNextQueuedRunForAgent(base.agentId);

    expect(executed).toContain(otherRunId);
    expect(await readRun(otherRunId)).toMatchObject({ status: "running" });
  });
});

describe("S1-16 claim hold events", () => {
  it("d: one event per run and reason after three passes; a second reason adds a second event", async () => {
    const base = await seedBase();
    const { workflowRunId: foreignWorkflowRunId } = await seedCloseoutWorkflow(base);
    const held = await seedHeldRun(base, foreignWorkflowRunId);
    const { claimer } = makeClaimer(base);

    await claimer.startNextQueuedRunForAgent(base.agentId);
    await claimer.startNextQueuedRunForAgent(base.agentId);
    await claimer.startNextQueuedRunForAgent(base.agentId);

    const first = await claimHoldEvents(held.runId);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ reasonCode: "c5_held", reason: "c5_held" });

    await db.update(heartbeatRuns).set({
      contextSnapshot: {
        issueId: base.issueId,
        missionId: base.missionId,
        providerBackoff: { malformed: true },
      },
      updatedAt: new Date(),
    }).where(eq(heartbeatRuns.id, held.runId));
    await claimer.startNextQueuedRunForAgent(base.agentId);

    const events = await claimHoldEvents(held.runId);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((event) => event.reasonCode))).toEqual(new Set(["c5_held", "retry_backoff"]));
  });

  it("d: a pacing-blocked claim writes the pacing event and leaves the run queued", async () => {
    const base = await seedBase();
    const { workflowRunId: foreignWorkflowRunId } = await seedCloseoutWorkflow(base);
    const held = await seedHeldRun(base, foreignWorkflowRunId);
    globalProviderPacingTracker.tripQuotaCircuitUntil({ adapterType: "process" }, Date.now() + 60_000);

    const outcome = await makeClaimer(base).claimer.claimQueuedRun(await readRun(held.runId));

    expect(outcome).toMatchObject({ kind: "waiting", reason: "pacing" });
    const events = await claimHoldEvents(held.runId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reasonCode: "pacing", reason: "pacing", layer: "queue_claim" });
    expect(await readRun(held.runId)).toMatchObject({ status: "queued" });
  });

  it("d: a blocked primary target with no fallback writes the blocked_primary event and leaves the run queued", async () => {
    const base = await seedBase();
    const { workflowRunId: foreignWorkflowRunId } = await seedCloseoutWorkflow(base);
    const held = await seedHeldRun(base, foreignWorkflowRunId);
    globalUsageLimitGate.recordProviderUnavailable({ adapterType: "process" }, { reason: "quota_exhausted" });

    const outcome = await makeClaimer(base).claimer.claimQueuedRun(await readRun(held.runId));

    expect(outcome).toMatchObject({ kind: "waiting", reason: "blocked_primary" });
    const events = await claimHoldEvents(held.runId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reasonCode: "blocked_primary", reason: "blocked_primary" });
    expect(await readRun(held.runId)).toMatchObject({ status: "queued" });
  });

  it("d: a claim made inside a transaction without the C5 owner runtime defers to the root and writes the root_deferred event", async () => {
    const base = await seedBase();
    const { workflowRunId: foreignWorkflowRunId } = await seedCloseoutWorkflow(base);
    const held = await seedHeldRun(base, foreignWorkflowRunId);

    const outcome = await db.transaction(async (tx) => {
      const { claimer } = makeClaimer(base, { claimDb: tx as unknown as Db, withoutC5OwnerRuntime: true });
      return claimer.claimQueuedRun(await readRun(held.runId));
    });

    expect(outcome).toMatchObject({ kind: "root_deferred" });
    expect(await readRun(held.runId)).toMatchObject({ status: "queued" });
    const events = await claimHoldEvents(held.runId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reasonCode: "root_deferred", reason: "root_deferred" });
  });
});

describe("S1-16 claim hold event codes", () => {
  it("d: covers the six fixed reason codes and maps c5_unknown to unknown", () => {
    expect(claimHoldReasonCode({ kind: "c5_held" })).toBe("c5_held");
    expect(claimHoldReasonCode({ kind: "c5_unknown" })).toBe("unknown");
    expect(claimHoldReasonCode({ kind: "root_deferred" })).toBe("root_deferred");
    expect(claimHoldReasonCode({ kind: "waiting", reason: "blocked_primary" })).toBe("blocked_primary");
    expect(claimHoldReasonCode({ kind: "waiting", reason: "pacing" })).toBe("pacing");
    expect(claimHoldReasonCode({ kind: "waiting", reason: "retry_backoff" })).toBe("retry_backoff");
  });

  it("d: an unknown error writes the fixed code and never its text", async () => {
    const events: Array<Record<string, unknown>> = [];
    const secret = "SECRET_UNKNOWN_ERROR_TEXT";
    const run = {
      id: randomUUID(),
      companyId: randomUUID(),
      issueId: null,
      wakeupRequestId: null,
      workflowStepRunId: null,
      contextSnapshot: {},
      error: secret,
    };
    const code = await recordClaimHoldForOutcome(
      async (event) => { events.push(event as Record<string, unknown>); },
      run,
      { kind: "c5_unknown" },
    );
    expect(code).toBe("unknown");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reasonCode: "unknown", reason: "unknown" });
    expect(JSON.stringify(events[0])).not.toContain(secret);
  });

  it("d/e: a throwing event writer does not stop the pass and another run starts", async () => {
    const base = await seedBase();
    const { workflowRunId: foreignWorkflowRunId } = await seedCloseoutWorkflow(base);
    const held = await seedHeldRun(base, foreignWorkflowRunId);
    const otherIssueId = randomUUID();
    await db.insert(issues).values({
      id: otherIssueId,
      companyId: base.companyId,
      missionId: base.missionId,
      title: "Other issue",
      status: "todo",
      assigneeAgentId: base.agentId,
    });
    const otherRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId: base.companyId,
      agentId: base.agentId,
      issueId: otherIssueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: { issueId: otherIssueId, missionId: base.missionId },
    });
    const { claimer, executed } = makeClaimer(base, {
      recordEvent: async (event) => {
        if (event.eventType === "queue_claim_held") throw new Error("hold event writer down");
        await recordHeartbeatQueueTransitionEvent(db, event);
      },
    });

    await expect(claimer.startNextQueuedRunForAgent(base.agentId)).resolves.toBeDefined();

    expect(await readRun(held.runId)).toMatchObject({ status: "queued" });
    expect(executed).toContain(otherRunId);
    expect(await readRun(otherRunId)).toMatchObject({ status: "running" });
  });
});
