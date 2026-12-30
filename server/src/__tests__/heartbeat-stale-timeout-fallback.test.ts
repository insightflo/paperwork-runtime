import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
} from "@paperwork/db";
import { runningProcesses } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.ts";
import {
  adapterFallbackEligibility,
  isAdapterFallbackEligibleFailureClass,
} from "../services/heartbeat-fallback-eligibility.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const workflowWakeCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../services/heartbeat-workflow-wake.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat-workflow-wake.js")>();
  const original = actual.insertWorkflowWakeRequest;
  return {
    ...actual,
    insertWorkflowWakeRequest: async (db: unknown, values: Record<string, unknown>, parentRunId?: string | null, options?: unknown) => {
      workflowWakeCalls.push({ ...values });
      return original(db as never, values as never, parentRunId ?? null, options as never);
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
const ACTIVE_TIMEOUT_MS = 900_000;
const SWEEP_OPTS = { activeExecutionTimeoutMs: ACTIVE_TIMEOUT_MS, queuedStaleThresholdMs: 0 } as const;
const ORDERED_FALLBACK_CONFIG = {
  command: "devin",
  fallback: {
    maxAttempts: 1,
    order: [{
      adapterType: "pi_local",
      command: "pi",
      provider: "deepseek",
      model: "deepseek-v4.1-flash",
      thinking: "high",
    }],
  },
};

type Db = ReturnType<typeof createDb>;
// [flaky-tests-1224 항목4] 회사별 1씩 증가하는 카운터로 prefix 유일성을 보장한다(text 컬럼 — 길이·문자 규칙 위반 없음).
let seedCounter = 0;

async function seedStaleRun(db: Db, input: {
  adapterConfig?: Record<string, unknown>;
  context?: Record<string, unknown>;
  mission?: boolean;
  retryOfRunId?: string;
} = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const runId = randomUUID();
  const wakeupRequestId = randomUUID();
  const missionId = input.mission ? randomUUID() : null;
  const prefix = `ST${String(++seedCounter)}${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  const staleAt = new Date(Date.now() - ACTIVE_TIMEOUT_MS - 1_000);
  await db.insert(companies).values({
    id: companyId, name: "Stale Fallback Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Stale Fallback Agent", role: "engineer", status: "paused",
    adapterType: "devin_local", adapterConfig: input.adapterConfig ?? ORDERED_FALLBACK_CONFIG,
    runtimeConfig: {}, permissions: {},
  });
  if (missionId) {
    await db.insert(missions).values({
      id: missionId, companyId, ownerAgentId: agentId, title: "Stale fallback mission", status: "active",
    });
  }
  await db.insert(agentWakeupRequests).values({
    id: wakeupRequestId, companyId, agentId, source: "assignment", triggerDetail: "system",
    reason: "issue_assigned", payload: { issueId, ...(missionId ? { missionId } : {}) }, missionId,
    status: "claimed", runId, claimedAt: staleAt, createdAt: staleAt, updatedAt: staleAt,
  });
  await db.insert(heartbeatRuns).values({
    id: runId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
    status: "running", wakeupRequestId, retryOfRunId: input.retryOfRunId ?? null,
    contextSnapshot: { issueId, ...(missionId ? { missionId } : {}), ...input.context },
    startedAt: staleAt, createdAt: staleAt, updatedAt: staleAt,
  });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "Stale fallback issue", status: "in_progress",
    priority: "medium", assigneeAgentId: agentId, checkoutRunId: runId, executionRunId: runId,
    issueNumber: 1, identifier: `${prefix}-1`,
  });
  return { companyId, agentId, issueId, runId, wakeupRequestId, missionId };
}

function trackLiveChild(runId: string, children: Set<ChildProcess>) {
  const child = spawn("sleep", ["60"]);
  children.add(child);
  runningProcesses.set(runId, { child, graceSec: 1 });
}

async function successors(db: Db, runId: string) {
  return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
}

async function issueRow(db: Db, issueId: string) {
  return db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
}

describeEmbeddedPostgres("heartbeat execution_stale_timeout adapter fallback", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const childProcesses = new Set<ChildProcess>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stale-fallback-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    workflowWakeCalls.length = 0;
    globalUsageLimitGate.clear();
    runningProcesses.clear();
    for (const child of childProcesses) child.kill("SIGKILL");
    childProcesses.clear();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("enqueues the ordered pi/deepseek fallback and transfers the issue execution lock", async () => {
    const seeded = await seedStaleRun(db);
    trackLiveChild(seeded.runId, childProcesses);

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    const oldRun = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId)).then((rows) => rows[0]);
    expect(oldRun).toMatchObject({ status: "timed_out", errorCode: "execution_stale_timeout" });
    const children = await successors(db, seeded.runId);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ status: "queued", retryOfRunId: seeded.runId, processLossRetryCount: 0 });
    expect(children[0]?.contextSnapshot).toMatchObject({
      retryOfRunId: seeded.runId,
      wakeReason: "adapter_fallback",
      fallbackOfRunId: seeded.runId,
      fallbackReason: "execution_stale_timeout",
      fallbackAttempt: 1,
      fallbackAdapterType: "pi_local",
      fallbackCommand: "pi",
      fallbackProvider: "deepseek",
      fallbackModel: "deepseek-v4.1-flash",
      fallbackThinking: "high",
      fallbackCandidateIndex: 0,
    });
    expect(await issueRow(db, seeded.issueId)).toMatchObject({
      executionRunId: children[0]?.id,
      checkoutRunId: seeded.runId,
      status: "in_progress",
    });
    expect(workflowWakeCalls.filter((call) => call.requestKind === "adapter_fallback")).toHaveLength(1);
  });

  it("does not enqueue a duplicate when a successor already exists", async () => {
    const seeded = await seedStaleRun(db);
    const existingRunId = randomUUID();
    const existingWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: existingWakeId,
      companyId: seeded.companyId,
      agentId: seeded.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "adapter_fallback",
      payload: { fallbackOfRunId: seeded.runId },
      status: "queued",
      runId: existingRunId,
    });
    await db.insert(heartbeatRuns).values({
      id: existingRunId,
      companyId: seeded.companyId,
      agentId: seeded.agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: existingWakeId,
      retryOfRunId: seeded.runId,
      contextSnapshot: { issueId: seeded.issueId, retryOfRunId: seeded.runId, wakeReason: "adapter_fallback", fallbackOfRunId: seeded.runId, fallbackAttempt: 1 },
    });
    await db.update(issues).set({ executionRunId: existingRunId }).where(eq(issues.id, seeded.issueId));
    trackLiveChild(seeded.runId, childProcesses);

    await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect((await successors(db, seeded.runId)).map((run) => run.id)).toEqual([existingRunId]);
    expect(workflowWakeCalls.filter((call) => call.requestKind === "adapter_fallback")).toHaveLength(0);
  });

  it("releases through the existing terminal path when the fallback attempt budget is exhausted", async () => {
    const seeded = await seedStaleRun(db, { context: { fallbackAttempt: 1 } });
    trackLiveChild(seeded.runId, childProcesses);

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    expect(await successors(db, seeded.runId)).toHaveLength(0);
    expect(await issueRow(db, seeded.issueId)).toMatchObject({ executionRunId: null, checkoutRunId: null, status: "blocked" });
  });

  it.each([
    ["no fallback config", {}],
    ["automatic disabled", { command: "devin", fallback: { ...ORDERED_FALLBACK_CONFIG.fallback, automatic: false } }],
  ])("does not enqueue or crash with %s", async (_label, adapterConfig) => {
    const seeded = await seedStaleRun(db, { adapterConfig });
    trackLiveChild(seeded.runId, childProcesses);

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    expect(await successors(db, seeded.runId)).toHaveLength(0);
    expect(await issueRow(db, seeded.issueId)).toMatchObject({ executionRunId: null, status: "blocked" });
  });

  it("classifies the explicit eligible and ineligible failure-class table", () => {
    for (const errorCode of ["cancelled", "budget_exceeded", "turn_budget_exceeded", "qa_artifact_verdict_failed", "per_call_time_fuse_exceeded", "no_progress_loop"]) {
      expect(adapterFallbackEligibility(errorCode).eligible).toBe(false);
      expect(isAdapterFallbackEligibleFailureClass(errorCode)).toBe(false);
    }
    for (const errorCode of ["process_lost", "shutdown_interrupted", "devin_local_routing_failed", "execution_stale_timeout", "adapter_failed"]) {
      expect(adapterFallbackEligibility(errorCode).eligible).toBe(true);
      expect(isAdapterFallbackEligibleFailureClass(errorCode)).toBe(true);
    }
    expect(adapterFallbackEligibility("execution_stale_timeout")).toMatchObject({ recoveryOrder: "fallback_directly" });
  });

  it("does not loop when a fallback child reaches stale timeout at maxAttempts", async () => {
    const parentId = randomUUID();
    const seededParentless = await seedStaleRun(db, {
      context: {
        fallbackAttempt: 1,
        fallbackOfRunId: parentId,
        wakeReason: "adapter_fallback",
      },
    });
    await db.insert(heartbeatRuns).values({
      id: parentId,
      companyId: seededParentless.companyId,
      agentId: seededParentless.agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "timed_out",
      errorCode: "execution_stale_timeout",
      finishedAt: new Date(),
    });
    await db.update(heartbeatRuns).set({ retryOfRunId: parentId }).where(eq(heartbeatRuns.id, seededParentless.runId));
    trackLiveChild(seededParentless.runId, childProcesses);

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    expect(await successors(db, seededParentless.runId)).toHaveLength(0);
  });

  it("uses the canonical mission-fenced insertWorkflowWakeRequest path for mission-linked fallback", async () => {
    const seeded = await seedStaleRun(db, { mission: true });
    trackLiveChild(seeded.runId, childProcesses);

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    const calls = workflowWakeCalls.filter((call) => call.requestKind === "adapter_fallback");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ reason: "adapter_fallback", missionId: seeded.missionId, issueId: seeded.issueId });
    const children = await successors(db, seeded.runId);
    expect(children).toHaveLength(1);
    const wake = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, children[0]!.wakeupRequestId!))
      .then((rows) => rows[0]);
    expect(wake).toMatchObject({ reason: "adapter_fallback", requestKind: "adapter_fallback", missionId: seeded.missionId, runId: children[0]!.id });
  });
});
