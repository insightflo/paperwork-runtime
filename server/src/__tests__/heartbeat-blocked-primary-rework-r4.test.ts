// [PROVIDER-OUTAGE-FAILOVER rework r4] 자동 전환 전 경로 계약(표 1-14 + 10b): 만료된 outage 홀드 위의
// target 은 그 프로브 리스를 소유한 run 만 시작할 수 있고, 시작하지 않은 run 은 리스를 붙잡지 않는다.
// - rows 2/3/5/11: checkpoint adapterType 불일치는 프로브 이전에 판정(리스 없이 대기, own/inherited 무관).
// - rows 4/6/7/12/13: substitute 후보도 이 run 의 id 로 프로브(다른 run 이 잡으면 다음 후보), 대체 유지 시
//   probeAcquired 실값 보고, persist/가드/클레임 루프/조기 return 실패 시 리스 반납 후 같은 에러 재throw.
// - row 9: inspect 는 게이트를 절대 바꾸지 않는다(peekProviderProbe). rows 10/10b/14: 폴백 후계는 상속 스탬프와
//   providerBackoff 를 버리고, 후보 미명시 호출부(orphan reaper 입력)는 order 체인의 다음 healthy 후보를 받는다.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, type Db } from "@paperwork/db";
import { makeTurnBudgetContinuationCheckpoint } from "@paperwork/adapter-utils";
import { resolveBlockedPrimaryClaim, isRunWaitingOnBlockedPrimary } from "../services/heartbeat-blocked-primary.js";
import { createHeartbeatQueueClaim } from "../services/heartbeat-queue-claim.js";
import { enqueueAdapterFallbackRun } from "../services/heartbeat-adapter-fallback-enqueue.js";
import { resolveAdapterFallbackConfig, resolveAdapterFallbackThinking, shouldQueueRunFailureAdapterFallback } from "../services/heartbeat-adapter-fallback.js";
import { providerBackoffClaimGate } from "../services/heartbeat-overload-backoff.js";
import { resolveAdapterFallbackAttempt } from "../services/heartbeat-run-context.js";
import type { HeartbeatRetryEnqueueDeps } from "../services/heartbeat-retry-enqueue.js";
import { globalUsageLimitGate, type UsageLimitKey } from "../services/usage-limit-gate.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";

const { claimGuardMock } = vi.hoisted(() => ({ claimGuardMock: vi.fn() }));
vi.mock("../services/heartbeat-recovery-guard.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/heartbeat-recovery-guard.js")>(), claimQueuedRunWithRecoveryGuard: claimGuardMock,
}));
type RunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

type RunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;
const PRIMARY: UsageLimitKey = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const PINNED: UsageLimitKey = { adapterType: "claude_local", provider: "anthropic", model: "pinned-model" };
const CAND_A: UsageLimitKey = { adapterType: "claude_local", provider: "zhipu", model: "glm-a" };
const CAND_B: UsageLimitKey = { adapterType: "claude_local", provider: "zhipu", model: "glm-b" };
const orderA = { command: "claude", provider: "anthropic", model: "claude-primary-model", fallback: { order: [{ provider: "zhipu", model: "glm-a" }] } };
const orderAB = { command: "claude", provider: "anthropic", model: "claude-primary-model", fallback: { order: [{ provider: "zhipu", model: "glm-a" }, { provider: "zhipu", model: "glm-b" }] } };
const noFallback = { command: "claude", provider: "anthropic", model: "claude-primary-model" };
const legacyFallback = { command: "claude", provider: "anthropic", model: "claude-primary-model", fallbackCommand: "codex-fallback" };
const stampedOnA = (stampId: string, extra: Record<string, unknown> = {}) => ({
  providerBlockSubstitution: stampId, fallbackReason: "provider_block_substitution", fallbackProvider: "zhipu", fallbackModel: "glm-a", fallbackAttempt: 1, fallbackCandidateIndex: 0, ...extra, });
const piCheckpoint = { turnBudgetContinuationCheckpoint: makeTurnBudgetContinuationCheckpoint({ adapterType: "pi_local", sessionId: "sess-r4" }) };
const enqueueDeps = { resolveSessionBeforeForWakeup: async () => null, appendRunEvent: async () => ({}) } as unknown as HeartbeatRetryEnqueueDeps;

describe("blocked-primary rework r4", () => {
  let db!: Db;
  let instance: EmbeddedPostgresInstance | null = null;
  let dataDir = "";

  beforeAll(async () => {
    const started = await startTempDatabase();
    db = createDb(started.connectionString);
    instance = started.instance;
    dataDir = started.dataDir;
  }, 60_000);
  afterAll(async () => { await instance?.stop(); if (dataDir) await fs.promises.rm(dataDir, { recursive: true, force: true }); });
  beforeEach(() => { claimGuardMock.mockReset(); globalUsageLimitGate.clear(); globalProviderPacingTracker.clear(); });

  async function seed(adapterConfig: Record<string, unknown>, opts: {
    runCount?: number; runtimeConfig?: Record<string, unknown>;
    issueOverrides?: Record<string, unknown> | ((index: number) => Record<string, unknown> | undefined);
    runContext?: (runId: string, index: number) => Record<string, unknown>;
    parentRunId?: string; parentStatus?: string; parentRetryOfRunId?: string; parentContext?: Record<string, unknown>;
  } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), suffix = companyId.slice(0, 8), base = Date.now();
    await db.insert(companies).values({ id: companyId, name: "Rework r4 co", issuePrefix: `R4${suffix.replace(/-/g, "")}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Rework r4 runner", role: "engineer", status: "active",
      adapterType: "claude_local", adapterConfig, runtimeConfig: opts.runtimeConfig ?? {}, permissions: {},
    });
    if (opts.parentRetryOfRunId) {
      await db.insert(heartbeatRuns).values({
        id: opts.parentRetryOfRunId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
        status: "failed", contextSnapshot: {}, createdAt: new Date(base - 2000), updatedAt: new Date(base - 2000),
      });
    }
    if (opts.parentRunId) {
      await db.insert(heartbeatRuns).values({
        id: opts.parentRunId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
        status: opts.parentStatus ?? "failed", retryOfRunId: opts.parentRetryOfRunId ?? null,
        ...(opts.parentContext ? { contextSnapshot: opts.parentContext } : {}),
        createdAt: new Date(base - 1000), updatedAt: new Date(base - 1000),
      });
    }
    const runIds: string[] = [];
    for (let index = 0; index < (opts.runCount ?? 1); index += 1) {
      const issueId = randomUUID(), runId = randomUUID();
      const overrides = typeof opts.issueOverrides === "function" ? opts.issueOverrides(index) : opts.issueOverrides;
      await db.insert(issues).values({
        id: issueId, companyId, identifier: `R4-${suffix}-${index}`, title: `r4 ${index}`, status: "todo",
        assigneeAgentId: agentId, ...(overrides ? { assigneeAdapterOverrides: overrides } : {}),
      });
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, issueId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
        contextSnapshot: { taskKey: `issue:${issueId}`, issueId, ...(opts.runContext ? opts.runContext(runId, index) : {}) },
        createdAt: new Date(base + index * 1000), updatedAt: new Date(base + index * 1000),
      });
      runIds.push(runId);
    }
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const runs = [];
    for (const runId of runIds) runs.push((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!);
    return { agent, runs, agentId };
  }

  const runRow = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0] ?? null;
  const ctxOf = async (id: string) => (await runRow(id))!.contextSnapshot as Record<string, unknown>;
  const claim = (run: RunRow, agent: AgentRow) => resolveBlockedPrimaryClaim({ db, run, agent });
  const isWait = (run: RunRow, agent: AgentRow) => isRunWaitingOnBlockedPrimary({ db, run, agent });
  const activeHold = (key: UsageLimitKey) => globalUsageLimitGate.recordProviderUnavailable(key, { reason: "entitlement", nowMs: Date.now() - 1_000, resetsAtMs: Date.now() + 60 * 60_000 });
  const expiredTombstone = (key: UsageLimitKey) => { const at = Date.now() - 20 * 60_000; globalUsageLimitGate.recordProviderUnavailable(key, { reason: "entitlement", nowMs: at, resetsAtMs: at + 60_000 }); };
  const probe = (key: UsageLimitKey) => globalUsageLimitGate.claimProviderProbe(key, "other-run");
  const queueClaim = (agent: AgentRow, executeRun: () => Promise<void> = async () => {}) => createHeartbeatQueueClaim({
    db, c5OwnerRuntime: undefined, getAgent: async () => agent, countRunningRunsForAgent: async () => 0,
    cancelRun: async () => {}, setWakeupStatus: async () => {}, recordQueueTransitionEvent: async () => {},
    getExecuteRun: () => executeRun, getResumeQueuedRuns: () => async () => {},
    getDrainC5RootNotifications: () => async () => {}, getFollowupQueueDeps: () => ({}) as never, });
  async function reaperEnqueue(agent: AgentRow, failedRun: RunRow) {
    const fallback = resolveAdapterFallbackConfig(agent.adapterConfig)!;
    return enqueueAdapterFallbackRun({ ...enqueueDeps, db } as unknown as HeartbeatRetryEnqueueDeps, failedRun, agent, new Date(), {
      fallbackCommand: fallback.command, fallbackProvider: fallback.provider, fallbackModel: fallback.model,
      fallbackThinking: resolveAdapterFallbackThinking(fallback, resolveAdapterFallbackAttempt(failedRun.contextSnapshot) + 1),
      fallbackReason: "process_lost",
    });
  }
  async function waitFor(cond: () => boolean, what: string) {
    for (const deadline = Date.now() + 3_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 25))) if (cond()) return;
    throw new Error(`Timed out waiting for ${what}`);
  }
  it("rows 2/3: an inherited stamp with a mismatched checkpoint waits before probing, keeping no lease (pinned and primary)", async () => {
    const parent = randomUUID();
    const mismatch = () => stampedOnA(parent, piCheckpoint);
    expiredTombstone(PINNED);
    const pinned = await seed(orderAB, { issueOverrides: { adapterConfig: { model: "pinned-model" } }, runContext: mismatch });
    expect(await claim(pinned.runs[0], pinned.agent)).toEqual({ kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" });
    expect(probe(PINNED)).toBe("admitted");
    expiredTombstone(PRIMARY);
    const primary = await seed(orderAB, { runContext: mismatch });
    expect(await claim(primary.runs[0], primary.agent)).toEqual({ kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" });
    expect(probe(PRIMARY)).toBe("admitted");
  });
  it("row 11: an own substitution stamp with a mismatched checkpoint waits in both pinned and primary branches", async () => {
    const own = (runId: string) => stampedOnA(runId, piCheckpoint);
    const pinned = await seed(orderAB, { issueOverrides: { adapterConfig: { model: "pinned-model" } }, runContext: own });
    expect(await claim(pinned.runs[0], pinned.agent)).toEqual({ kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" });
    const primary = await seed(orderAB, { runContext: own });
    expect(await claim(primary.runs[0], primary.agent)).toEqual({ kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" });
  });
  it("row 4: with one fallback exactly one queued run starts on it; the other waits on the probe; recordSuccess reopens it", async () => {
    activeHold(PRIMARY);
    expiredTombstone(CAND_A);
    const { agent, runs } = await seed(orderA, { runCount: 2 });
    expect((await claim(runs[0], agent)).kind).toBe("proceed");
    expect(await claim(runs[1], agent)).toEqual({ kind: "wait", reason: "provider_probe_in_flight" });
    globalUsageLimitGate.recordSuccess(CAND_A);
    expect((await claim(runs[1], agent)).kind).toBe("proceed");
  });
  it("row 4: with two fallbacks the second run takes the next healthy candidate", async () => {
    activeHold(PRIMARY);
    expiredTombstone(CAND_A);
    const { agent, runs } = await seed(orderAB, { runCount: 2 });
    expect((await claim(runs[0], agent)).kind).toBe("proceed");
    expect((await claim(runs[1], agent)).kind).toBe("proceed");
    expect((await ctxOf(runs[1].id)).fallbackModel).toBe("glm-b");
    expect((await ctxOf(runs[1].id)).fallbackCandidateIndex).toBe(1);
  });
  it("row 5: a candidate whose adapterType mismatches the checkpoint waits before probing (no lease)", async () => {
    activeHold(PRIMARY);
    expiredTombstone(CAND_A);
    expiredTombstone(CAND_B);
    const { agent, runs } = await seed(orderAB, { runContext: () => piCheckpoint });
    expect(await claim(runs[0], agent)).toEqual({ kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" });
    expect(probe(CAND_A)).toBe("admitted");
    expect(probe(CAND_B)).toBe("admitted");
  });
  it("row 6: an unchanged substitute decision reports the real probe ownership", async () => {
    activeHold(PRIMARY);
    expiredTombstone(CAND_A);
    const { agent, runs } = await seed(orderA);
    expect((await claim(runs[0], agent)).kind).toBe("proceed");
    const again = await claim((await runRow(runs[0].id))!, agent);
    expect(again.kind).toBe("proceed");
    if (again.kind === "proceed") expect(again.probeAcquired).toBe(true);
  });
  it("row 7: a persist failure after the probe releases the lease and rethrows the same error", async () => {
    const boom = new Error("persist boom");
    expiredTombstone(PRIMARY);
    const parent = randomUUID();
    const { agent } = await seed(orderAB);
    const run = { id: "run-7a", companyId: "co-7a", agentId: agent.id, issueId: null, invocationSource: "assignment",
      triggerDetail: "system", status: "queued", retryOfRunId: null, contextSnapshot: stampedOnA(parent),
      createdAt: new Date(), updatedAt: new Date() } as unknown as RunRow;
    const throwingDb = { update: () => ({ set: () => ({ where: () => ({ returning: () => Promise.reject(boom) }) }) }) } as unknown as Db;
    await expect(resolveBlockedPrimaryClaim({ db: throwingDb, run, agent })).rejects.toBe(boom);
    expect(probe(PRIMARY)).toBe("admitted");
  });
  it("row 7: a claim guard failure after the probe releases the lease and rethrows the same error", async () => {
    const boom = new Error("guard boom");
    expiredTombstone(PRIMARY);
    const { agent, runs } = await seed(noFallback);
    claimGuardMock.mockRejectedValue(boom);
    await expect(queueClaim(agent).claimQueuedRun(runs[0])).rejects.toBe(boom);
    expect(probe(PRIMARY)).toBe("admitted");
  });
  it("row 9: inspecting a run that owns a live lease leaves the lease in place", async () => {
    expiredTombstone(PRIMARY);
    const { agent, runs } = await seed(noFallback);
    expect((await claim(runs[0], agent)).kind).toBe("proceed");
    expect(await isWait(runs[0], agent)).toBe(false);
    expect(probe(PRIMARY)).toBe("wait");
  });
  it("row 9: inspect answers match claim answers for open, admitted, wait and blocked", async () => {
    const { agent, runs } = await seed(noFallback, { runCount: 2 });
    expect(await isWait(runs[0], agent)).toBe(false);
    expiredTombstone(PRIMARY);
    expect((await claim(runs[0], agent)).kind).toBe("proceed");
    expect(await isWait(runs[0], agent)).toBe(false);
    expect(await isWait(runs[1], agent)).toBe(true);
    activeHold(PRIMARY);
    expect(await isWait(runs[1], agent)).toBe(true);
  });
  it("row 12: a claimed run whose execution returns early releases the probe lease in the execution finally", async () => {
    expiredTombstone(PRIMARY);
    const { agent, runs } = await seed(noFallback);
    claimGuardMock.mockImplementation(async (_d: unknown, run: RunRow) => ({ kind: "claimed", run }));
    await queueClaim(agent).startNextQueuedRunForAgent(agent.id);
    await waitFor(() => probe(PRIMARY) === "admitted", "row 12 probe release");
  });
  it("row 13: a claim loop failure after earlier claims releases those leases and rethrows the same error", async () => {
    const boom = new Error("loop boom");
    expiredTombstone(PRIMARY);
    const { agent, runs } = await seed(noFallback, {
      runCount: 2, runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } },
      issueOverrides: (index) => (index === 1 ? { adapterConfig: { model: "pinned-model" } } : undefined),
    });
    claimGuardMock.mockImplementation(async (_d: unknown, run: RunRow) => (run.id === runs[0].id ? { kind: "claimed", run } : Promise.reject(boom)));
    await expect(queueClaim(agent).startNextQueuedRunForAgent(agent.id)).rejects.toBe(boom);
    expect(probe(PRIMARY)).toBe("admitted");
    // [PR-1672 review item 3] run 1 은 claimQueuedRun 의 acquire(L276)를 실제로 통과했으므로,
    //   클레임 루프가 run 2 에서 예외로 끝나면 pacing inflight 슬롯도 프로브 리스와 함께 반납되어야 한다.
    expect(globalProviderPacingTracker.inFlightCount()).toBe(0);
  });
  it("rows 10/10b: a substituted run's process_lost successor is a genuine fallback on candidate B (blocked or healthy primary)", async () => {
    const xId = randomUUID();
    const { agent } = await seed(orderAB, { parentRunId: xId, parentStatus: "failed", parentContext: stampedOnA(xId) });
    const first = await reaperEnqueue(agent, (await runRow(xId))!);
    const second = await reaperEnqueue(agent, (await runRow(xId))!);
    for (const successor of [first, second]) {
      const ctx = successor.contextSnapshot as Record<string, unknown>;
      expect(ctx.providerBlockSubstitution).toBeUndefined();
      expect(ctx.wakeReason).toBe("adapter_fallback");
      expect(ctx.fallbackCandidateIndex).toBe(1);
      expect(ctx.fallbackAttempt).toBe(2);
      expect(ctx.fallbackModel).toBe("glm-b");
      expect(successor.retryOfRunId).toBe(xId);
    }
    expect(shouldQueueRunFailureAdapterFallback({ run: first, fallback: resolveAdapterFallbackConfig(agent.adapterConfig)! })).toBe(false);
    activeHold(PRIMARY);
    expect((await claim(first, agent)).kind).toBe("proceed");
    expect((await ctxOf(first.id)).fallbackModel).toBe("glm-b");
    globalUsageLimitGate.clear();
    expect((await claim(second, agent)).kind).toBe("proceed");
    expect((await ctxOf(second.id)).fallbackModel).toBe("glm-b");
  });
  it("row 10b: when every remaining candidate is blocked the successor targets the next order entry, waits, then starts after the hold ends", async () => {
    const xId = randomUUID();
    activeHold(PRIMARY);
    activeHold(CAND_B);
    const { agent } = await seed(orderAB, { parentRunId: xId, parentStatus: "failed", parentContext: stampedOnA(xId) });
    const successor = await reaperEnqueue(agent, (await runRow(xId))!);
    expect((successor.contextSnapshot as Record<string, unknown>).fallbackModel).toBe("glm-b");
    expect(await claim(successor, agent)).toEqual({ kind: "wait", reason: "provider_unavailable_fallback_target_blocked" });
    globalUsageLimitGate.clear();
    activeHold(PRIMARY);
    expiredTombstone(CAND_B);
    expect((await claim(successor, agent)).kind).toBe("proceed");
  });
  it("row 10b: a legacy command-only fallback config keeps today's successor shape", async () => {
    const xId = randomUUID();
    const { agent } = await seed(legacyFallback, { parentRunId: xId, parentStatus: "failed", parentContext: { providerBlockSubstitution: xId, fallbackCommand: "codex-fallback", fallbackReason: "provider_block_substitution", fallbackAttempt: 1 } });
    const ctx = (await reaperEnqueue(agent, (await runRow(xId))!)).contextSnapshot as Record<string, unknown>;
    expect(ctx.fallbackCommand).toBe("codex-fallback");
    expect(ctx.fallbackCandidateIndex).toBeUndefined();
    expect(ctx.fallbackProvider).toBeUndefined();
    expect(ctx.providerBlockSubstitution).toBeUndefined();
    expect(ctx.fallbackAttempt).toBe(2);
  });
  it("row 14: a fallback successor drops the parent providerBackoff contract so the claim gate stays absent", async () => {
    const grandparent = randomUUID(), xId = randomUUID();
    const { agent } = await seed(orderAB, {
      parentRunId: xId, parentStatus: "failed", parentRetryOfRunId: grandparent,
      parentContext: { providerBackoff: { schemaVersion: 1, kind: "provider_transient_retry", notBefore: new Date(Date.now() - 60_000).toISOString(), attempt: 1, maxAttempts: 6, errorClass: "rate_limit", parentRunId: grandparent } },
    });
    const successor = await reaperEnqueue(agent, (await runRow(xId))!);
    expect(providerBackoffClaimGate(successor.contextSnapshot, new Date(), successor.retryOfRunId)).toBe("absent");
    claimGuardMock.mockImplementation(async (_d: unknown, run: RunRow) => ({ kind: "claimed", run }));
    expect((await queueClaim(agent).claimQueuedRun(successor)).kind).toBe("claimed");
  });
});
