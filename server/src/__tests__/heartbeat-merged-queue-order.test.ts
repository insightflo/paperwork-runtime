// [WAKE-STARVATION-1224 Stage B] 병합 큐(queued run + run-less wake) 순서/스킵 계약.
// 오늘 claimAvailableHeartbeatRuns 은 queued run 을 먼저 소진한 뒤에야 run-less wake 를
// 승격한다 — 나중에 만들어진 run 이 더 오래된 wake 를 계속 앞지르고(2026-12-24 기아),
// provider 차단/속도조절/재시도 백오프 대기 중인 선두 항목이 같은 pass 의 뒤 항목을 막는다.
// a/e/h 는 기준(Stage A 커밋)에서 실패해야 하고 j/k 는 보호 시험이다(guard).
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { activityLog, agents, agentWakeupRequests, companies, heartbeatRuns, issues, missions, type Db } from "@paperwork/db";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { promoteQueuedWakeupRequest as runWakePromotion, type HeartbeatFollowupPromotionDeps } from "../services/heartbeat-followup-promotion.js";
import type { HeartbeatFollowupQueueDeps } from "../services/heartbeat-followup-queue.js";
import { createHeartbeatQueueClaim } from "../services/heartbeat-queue-claim.js";
import type { QaFileOwnerRuntime } from "../services/workflow/control-flow/qa-remediation-runtime.js";
import { globalProviderPacingTracker, type ProviderPacingKey } from "../services/heartbeat-provider-pacing-tracker.js";
import { globalUsageLimitGate, type UsageLimitKey } from "../services/usage-limit-gate.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

// Only the guarded claim is replaced at the module boundary; the merged walk
// (claimAvailableHeartbeatRuns) and every pre-claim gate stay production code.
const { claimGuardMock } = vi.hoisted(() => ({ claimGuardMock: vi.fn() }));
vi.mock("../services/heartbeat-recovery-guard.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/heartbeat-recovery-guard.js")>(),
  claimQueuedRunWithRecoveryGuard: claimGuardMock,
}));

type RunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;
const PRIMARY: UsageLimitKey = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const noFallback = { command: "claude", provider: "anthropic", model: "claude-primary-model" };
const minutesAgo = (min: number) => new Date(Date.now() - min * 60_000);

let db!: Db;
let opened!: Awaited<ReturnType<typeof terminalDatabase>>;
const claims: string[] = [];

beforeAll(async () => {
  opened = await terminalDatabase();
  db = opened.db;
}, 60_000);

beforeEach(() => {
  claimGuardMock.mockReset();
  globalUsageLimitGate.clear();
  globalProviderPacingTracker.clear();
  claims.length = 0;
  claimGuardMock.mockImplementation(async (_deps: unknown, run: RunRow) => {
    claims.push(run.id);
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued")));
    return { kind: "claimed", run };
  });
});

afterEach(async () => {
  await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
  await db.delete(heartbeatRuns);
  await db.delete(agentWakeupRequests);
  await db.delete(activityLog);
  await db.delete(issues);
  await db.delete(missions);
  await db.delete(agents);
  await db.delete(companies);
}, 60_000);

afterAll(async () => {
  await opened?.close();
});

async function seedAgent(input: { maxConcurrentRuns?: number; adapterType?: string; adapterConfig?: Record<string, unknown> } = {}) {
  const companyId = randomUUID(), agentId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: "Merged queue co",
    issuePrefix: `MQ${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  const [agent] = await db.insert(agents).values({
    id: agentId, companyId, name: "Merged queue runner", role: "engineer", status: "active",
    adapterType: input.adapterType ?? "process", adapterConfig: input.adapterConfig ?? {},
    runtimeConfig: { heartbeat: { maxConcurrentRuns: input.maxConcurrentRuns ?? 1 } }, permissions: {},
  }).returning();
  return { companyId, agentId, agent: agent! };
}

async function seedMissionIssue(companyId: string, agentId: string, overrides: Record<string, unknown> = {}) {
  const missionId = randomUUID(), issueId = randomUUID();
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Merged queue mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "Merged queue issue", status: "todo", assigneeAgentId: agentId, ...overrides,
  });
  return { missionId, issueId };
}

async function insertWake(companyId: string, agentId: string, input: { missionId: string; issueId: string; requestedAt: Date }) {
  const id = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id, companyId, agentId, source: "assignment", triggerDetail: "system", reason: "issue_assigned",
    payload: { issueId: input.issueId, missionId: input.missionId, mutation: "issue_assigned" },
    status: "queued", requestKind: "issue_assigned", issueId: input.issueId, missionId: input.missionId,
    requestedByActorType: "system", requestedAt: input.requestedAt,
  });
  return id;
}

async function insertQueuedRun(companyId: string, agentId: string, input: {
  missionId: string; issueId?: string | null; createdAt: Date; status?: string; retryOfRunId?: string;
  context?: Record<string, unknown>;
}) {
  const id = randomUUID();
  await db.insert(heartbeatRuns).values({
    id, companyId, agentId, issueId: input.issueId ?? null, invocationSource: "assignment", triggerDetail: "system",
    status: input.status ?? "queued", wakeupRequestId: null, retryOfRunId: input.retryOfRunId ?? null,
    contextSnapshot: { issueId: input.issueId ?? null, missionId: input.missionId, ...input.context },
    createdAt: input.createdAt, updatedAt: input.createdAt,
  });
  return id;
}

function makeQueueClaim(agent: AgentRow) {
  const promotionDeps: HeartbeatFollowupPromotionDeps = {
    deferredWakeContextKey: "deferredWakeContext",
    issueRunStartStatuses: ["backlog", "todo", "in_progress", "blocked"],
    enrichWakeContextSnapshot,
    resolveSessionBeforeForWakeup: async () => null,
  };
  const followupQueueDeps: HeartbeatFollowupQueueDeps = {
    db, deferredWakeContextKey: "deferredWakeContext",
    promotedRejectIssueStatuses: new Set(["done", "cancelled"]),
    enrichWakeContextSnapshot, isWorkflowStepResumeWake,
    getInvocationBlock: async () => null,
    promote: (tx, input) => runWakePromotion(promotionDeps, tx, input),
  };
  return createHeartbeatQueueClaim({
    db,
    c5OwnerRuntime: {} as unknown as QaFileOwnerRuntime, // production always opts in; false hides the defect
    getAgent: async () => agent,
    countRunningRunsForAgent: async () => 0,
    cancelRun: async () => {},
    setWakeupStatus: async () => {},
    recordQueueTransitionEvent: async () => {},
    getExecuteRun: () => async () => {},
    getResumeQueuedRuns: () => async () => {},
    getDrainC5RootNotifications: () => async () => {},
    getFollowupQueueDeps: () => followupQueueDeps,
  });
}

const wakeRunId = async (wakeId: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)))[0]?.runId ?? null;
const agentRunIds = async (agentId: string) => (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).map((row) => row.id);

describe("merged heartbeat queue order (runs + run-less wakes)", () => {
  it("[a] an older run-less mission wake starts before later queued runs of different missions, also while newer runs keep arriving", async () => {
    const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns: 1 });
    const wakeA = await seedMissionIssue(companyId, agentId);
    const wakeA2 = await seedMissionIssue(companyId, agentId);
    const runB = await seedMissionIssue(companyId, agentId);
    const runC = await seedMissionIssue(companyId, agentId);
    const w1 = await insertWake(companyId, agentId, { ...wakeA, requestedAt: minutesAgo(30) });
    const w2 = await insertWake(companyId, agentId, { ...wakeA2, requestedAt: minutesAgo(20) });
    const r1 = await insertQueuedRun(companyId, agentId, { ...runB, createdAt: minutesAgo(10) });
    const r2 = await insertQueuedRun(companyId, agentId, { ...runC, createdAt: minutesAgo(5) });
    const claimer = makeQueueClaim(agent);

    await claimer.startNextQueuedRunForAgent(agentId);

    const w1Run = await wakeRunId(w1);
    expect(w1Run).toBeTruthy();
    expect(claims).toEqual([w1Run]);
    expect(await wakeRunId(w2)).toBeNull();
    for (const runId of [r1, r2]) expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId))).toMatchObject([{ status: "queued" }]);

    // newer review runs keep arriving: the second-oldest wake still beats every later run
    const runD = await seedMissionIssue(companyId, agentId);
    const r3 = await insertQueuedRun(companyId, agentId, { ...runD, createdAt: minutesAgo(1) });
    await claimer.startNextQueuedRunForAgent(agentId);

    expect(claims).toEqual([w1Run, await wakeRunId(w2)]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, r3))).toMatchObject([{ status: "queued" }]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, r1))).toMatchObject([{ status: "queued" }]);
  });

  it("[e] with two free slots exactly the two first items in merged order start, never three", async () => {
    const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns: 2 });
    const wakeA = await seedMissionIssue(companyId, agentId);
    const runB = await seedMissionIssue(companyId, agentId);
    const wakeC = await seedMissionIssue(companyId, agentId);
    const runD = await seedMissionIssue(companyId, agentId);
    const w1 = await insertWake(companyId, agentId, { ...wakeA, requestedAt: minutesAgo(40) });
    const r1 = await insertQueuedRun(companyId, agentId, { ...runB, createdAt: minutesAgo(30) });
    const w2 = await insertWake(companyId, agentId, { ...wakeC, requestedAt: minutesAgo(20) });
    const r2 = await insertQueuedRun(companyId, agentId, { ...runD, createdAt: minutesAgo(10) });

    await makeQueueClaim(agent).startNextQueuedRunForAgent(agentId);

    const w1Run = await wakeRunId(w1);
    expect(w1Run).toBeTruthy();
    expect(claims).toEqual([w1Run, r1]); // first two in merged order (wake, run)
    expect(await wakeRunId(w2)).toBeNull(); // the third item is never promoted
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, r2))).toMatchObject([{ status: "queued" }]);
    expect(await agentRunIds(agentId)).toHaveLength(3); // r1, r2 + the promoted w1 run only
  });

  it("[h] a retry-backoff head does not stop a later claimable queued run", async () => {
    const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns: 1 });
    const missionA = await seedMissionIssue(companyId, agentId);
    const missionB = await seedMissionIssue(companyId, agentId);
    const parent = await insertQueuedRun(companyId, agentId, { ...missionA, createdAt: minutesAgo(60), status: "failed" });
    const head = await insertQueuedRun(companyId, agentId, {
      ...missionA, createdAt: minutesAgo(30), retryOfRunId: parent,
      context: { providerBackoff: { schemaVersion: 1, kind: "provider_transient_retry",
        notBefore: new Date(Date.now() + 60_000).toISOString(), attempt: 1, maxAttempts: 6,
        errorClass: "rate_limit", parentRunId: parent } },
    });
    const later = await insertQueuedRun(companyId, agentId, { ...missionB, createdAt: minutesAgo(1) });

    await makeQueueClaim(agent).startNextQueuedRunForAgent(agentId);

    expect(claims).toEqual([later]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, head))).toMatchObject([{ status: "queued" }]);
  });

  it("[h] a blocked-primary head does not stop a later pinned claimable run", async () => {
    const { companyId, agentId, agent } = await seedAgent({ adapterType: "claude_local", adapterConfig: noFallback, maxConcurrentRuns: 1 });
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY, { reason: "entitlement" });
    const missionA = await seedMissionIssue(companyId, agentId);
    const missionB = await seedMissionIssue(companyId, agentId, { assigneeAdapterOverrides: { adapterConfig: { provider: "anthropic", model: "pinned-model" } } });
    const head = await insertQueuedRun(companyId, agentId, { ...missionA, createdAt: minutesAgo(30) });
    const later = await insertQueuedRun(companyId, agentId, { ...missionB, createdAt: minutesAgo(1) });

    await makeQueueClaim(agent).startNextQueuedRunForAgent(agentId);

    expect(claims).toEqual([later]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, head))).toMatchObject([{ status: "queued" }]);
  });

  it("[h] a pacing head does not stop a later claimable run on another target", async () => {
    const pacingKey: ProviderPacingKey = { adapterType: "process", provider: "test-provider", model: "test-model" };
    const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns: 2, adapterConfig: { provider: "test-provider", model: "test-model" } });
    globalProviderPacingTracker.acquire("paced-run-1", pacingKey, agentId);
    globalProviderPacingTracker.acquire("paced-run-2", pacingKey, agentId);
    const missionA = await seedMissionIssue(companyId, agentId);
    const missionB = await seedMissionIssue(companyId, agentId);
    const head = await insertQueuedRun(companyId, agentId, { ...missionA, createdAt: minutesAgo(30) });
    const later = await insertQueuedRun(companyId, agentId, {
      ...missionB, createdAt: minutesAgo(1), context: { fallbackProvider: "other-provider", fallbackModel: "other-model" },
    });

    await makeQueueClaim(agent).startNextQueuedRunForAgent(agentId);

    expect(claims).toEqual([later]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, head))).toMatchObject([{ status: "queued" }]);
  });

  it("[j guard] more than four older same-mission wakes cannot hide the same-mission queued run", async () => {
    const { companyId, agentId, agent } = await seedAgent({ maxConcurrentRuns: 1 });
    const mission = await seedMissionIssue(companyId, agentId);
    const runId = await insertQueuedRun(companyId, agentId, { ...mission, createdAt: minutesAgo(1) });
    const wakeIds: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      wakeIds.push(await insertWake(companyId, agentId, { ...mission, requestedAt: minutesAgo(10 + index) }));
    }

    await makeQueueClaim(agent).startNextQueuedRunForAgent(agentId);

    expect(claims).toEqual([runId]);
    for (const wakeId of wakeIds) {
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)))
        .toMatchObject([{ status: "queued", runId: null }]);
    }
  });

  it("[k guard] during a provider block at most slot-count runs wait and repeated passes add no more", async () => {
    const { companyId, agentId, agent } = await seedAgent({ adapterType: "claude_local", adapterConfig: noFallback, maxConcurrentRuns: 2 });
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY, { reason: "entitlement" });
    const w1 = await insertWake(companyId, agentId, { ...await seedMissionIssue(companyId, agentId), requestedAt: minutesAgo(30) });
    const w2 = await insertWake(companyId, agentId, { ...await seedMissionIssue(companyId, agentId), requestedAt: minutesAgo(20) });
    const w3 = await insertWake(companyId, agentId, { ...await seedMissionIssue(companyId, agentId), requestedAt: minutesAgo(10) });
    const claimer = makeQueueClaim(agent);

    await claimer.startNextQueuedRunForAgent(agentId);
    expect(await agentRunIds(agentId)).toHaveLength(2); // exactly the two free slots wait on the block
    expect(await wakeRunId(w3)).toBeNull();
    expect(claims).toEqual([]);

    await claimer.startNextQueuedRunForAgent(agentId); // repeated pass
    expect(await agentRunIds(agentId)).toHaveLength(2); // no pile-up
    expect(await wakeRunId(w3)).toBeNull();
    expect(claims).toEqual([]);
  });
});
