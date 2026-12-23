// [PROVIDER-OUTAGE-FAILOVER rework r2] 최종 재작업 계약(리드 확정 5건 + 검증자 D1/D2):
// - 상속 substitution 스탬프(부모 run id + fallback* 오버레이)를 가진 자식 run(retry/turn-budget
//   continuation)은 매 클레임마다 벗겨 재계산한다: 1차 healthy → 1차 복귀, 1차 blocked → 자기 스탬프로
//   재대체, checkpoint adapterType 불일치 → 기다린다. 핀은 만료 후 프로브 1회 규칙 + 스탬프 스트립,
//   프로브 리스는 executeRun 모든 종료 경로에서 반납, 만료 tombstone 위 ordinary 실패가 단일
//   프로브 보장을 지우지 않고, stale-timeout 폴백도 provider-less 후보를 실제 실행 키로 조회한다.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, instanceSettings, issues, type Db } from "@paperwork/db";
import { makeTurnBudgetContinuationCheckpoint } from "@paperwork/adapter-utils";
import { heartbeatService } from "../services/heartbeat.ts";
import { resolveBlockedPrimaryClaim } from "../services/heartbeat-blocked-primary.js";
import { recoverExecutionStaleTimeoutRun } from "../services/heartbeat-stale-timeout-recovery.js";
import type { HeartbeatOrphanReaperDeps } from "../services/heartbeat-orphan-reaper.js";
import { TURN_BUDGET_CONTINUATION_FALLBACK_RUN_ID_KEY } from "../services/heartbeat-adapter-fallback.js";
import { TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY } from "../services/heartbeat-retry-context.js";
import { createUsageLimitGate, DEFAULT_QUOTA_FALLBACK_HOLD_MS, globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";

const executeSpy = vi.fn();
const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

const NOW_MS = 1_000_000;
const PRIMARY_KEY = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const PINNED_KEY = { adapterType: "claude_local", provider: "anthropic", model: "pinned-model" };
const withFallbackConfig = {
  command: "claude", provider: "anthropic", model: "claude-primary-model",
  fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] },
};
const crossAdapterConfig = {
  command: "claude", provider: "anthropic", model: "claude-primary-model",
  fallback: { order: [{ adapterType: "pi_local", provider: "zhipu", model: "glm-5.3-flash" }] },
};
const noFallbackConfig = { command: "claude", provider: "anthropic", model: "claude-primary-model" };
const providerlessFallbackConfig = {
  command: "claude", provider: "anthropic", model: "claude-primary-model",
  fallback: { order: [{ model: "glm-fallback-model" }] },
};
async function waitFor<T>(probe: () => T | Promise<T | null | undefined> | null | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
async function runRow(db: Db, runId: string) {
  return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0] ?? null;
}

async function seed(db: Db, adapterConfig: Record<string, unknown>, opts: {
  runCount?: number;
  issueOverrides?: Record<string, unknown>;
  retryOfRunId?: string | null;
  runContext?: (runId: string, index: number) => Record<string, unknown>;
} = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const suffix = companyId.slice(0, 8);
  const base = Date.now();
  await db.insert(companies).values({ id: companyId, name: "Rework r2 co", issuePrefix: `R2${suffix.replace(/-/g, "")}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Rework r2 runner", role: "engineer", status: "active",
    adapterType: "claude_local", adapterConfig, runtimeConfig: {}, permissions: {},
  });
  if (opts.retryOfRunId) {
    await db.insert(heartbeatRuns).values({
      id: opts.retryOfRunId, companyId, agentId, invocationSource: "automation", triggerDetail: "system", status: "failed",
      contextSnapshot: {}, createdAt: new Date(base - 1000), updatedAt: new Date(base - 1000),
    });
  }
  for (let index = 0; index < (opts.runCount ?? 1); index += 1) {
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, identifier: `R2-${suffix}-${index}`, title: `Rework r2 issue ${index}`, status: "todo",
      assigneeAgentId: agentId, ...(opts.issueOverrides ? { assigneeAdapterOverrides: opts.issueOverrides } : {}),
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, issueId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
      ...(opts.retryOfRunId ? { retryOfRunId: opts.retryOfRunId } : {}),
      contextSnapshot: { taskKey: `issue:${issueId}`, issueId, ...(opts.runContext ? opts.runContext(runId, index) : {}) },
      createdAt: new Date(base + index * 1000), updatedAt: new Date(base + index * 1000),
    });
  }
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)).orderBy(heartbeatRuns.createdAt);
  return { agent, runs: runs.filter((run) => run.id !== opts.retryOfRunId), agentId };
}

function inheritedSubstitutionContext(parentRunId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerBlockSubstitution: parentRunId,
    fallbackReason: "provider_block_substitution",
    fallbackProvider: "zhipu",
    fallbackModel: "glm-5.3-flash",
    fallbackAttempt: 1,
    fallbackCandidateIndex: 0,
    ...extra,
  };
}

function continuationContext(parentRunId: string, checkpointAdapterType: string, extra: Record<string, unknown> = {}) {
  return inheritedSubstitutionContext(parentRunId, {
    [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: parentRunId,
    [TURN_BUDGET_CONTINUATION_FALLBACK_RUN_ID_KEY]: parentRunId,
    turnBudgetContinuationCheckpoint: makeTurnBudgetContinuationCheckpoint({ adapterType: checkpointAdapterType, sessionId: "sess-r2" }),
    ...extra,
  });
}
describe("blocked-primary rework r2", () => {
  let db!: Db;
  let instance: EmbeddedPostgresInstance | null = null;
  let dataDir = "";

  beforeAll(async () => {
    const started = await startTempDatabase();
    db = createDb(started.connectionString);
    instance = started.instance;
    dataDir = started.dataDir;
    process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "rework-r2-test";
    await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: true } }).onConflictDoNothing();
  }, 60_000);
  afterAll(async () => {
    process.env.PAPERCLIP_HOME = originalPaperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;
    await instance?.stop();
    if (dataDir) await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    executeSpy.mockReset();
    globalUsageLimitGate.clear();
    globalProviderPacingTracker.clear();
  });
  it("keeps the single-probe guarantee when an ordinary failure lands on an expired unavailable tombstone", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: NOW_MS });
    const expiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
    gate.recordProviderFailure(PRIMARY_KEY, { nowMs: expiredAt + 1_000 });
    expect(gate.isBlocked(PRIMARY_KEY, expiredAt + 2_000)).toMatchObject({ blocked: true, kind: "failed" });
    expect(gate.claimProviderProbe(PRIMARY_KEY, "run-a", { nowMs: expiredAt + 2_000 })).toBe("admitted");
    expect(gate.claimProviderProbe(PRIMARY_KEY, "run-b", { nowMs: expiredAt + 2_001 })).toBe("wait");
    gate.recordSuccess(PRIMARY_KEY);
    expect(gate.claimProviderProbe(PRIMARY_KEY, "run-c", { nowMs: expiredAt + 3_000 })).toBe("open");
  });

  it("strips an inherited substitution stamp on a plain retry child when the primary is healthy", async () => {
    const parentRunId = randomUUID();
    const { agent, runs } = await seed(db, withFallbackConfig, {
      retryOfRunId: parentRunId, runContext: () => inheritedSubstitutionContext(parentRunId),
    });
    const decision = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });
    expect(decision.kind).toBe("proceed");
    const context = (await runRow(db, runs[0].id))?.contextSnapshot as Record<string, unknown>;
    expect(context.providerBlockSubstitution).toBeUndefined();
    expect(context.fallbackProvider).toBeUndefined();
    expect(context.fallbackAttempt).toBeUndefined();
  });
  it("re-stamps a plain retry child with its own id while the primary is still blocked", async () => {
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    const parentRunId = randomUUID();
    const { agent, runs } = await seed(db, withFallbackConfig, {
      retryOfRunId: parentRunId, runContext: () => inheritedSubstitutionContext(parentRunId),
    });
    const decision = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });
    expect(decision.kind).toBe("proceed");
    const context = (await runRow(db, runs[0].id))?.contextSnapshot as Record<string, unknown>;
    expect(context.providerBlockSubstitution).toBe(runs[0].id);
    expect(context.fallbackAttempt).toBe(1);
  });
  it("waits when a continuation of a substituted run has a checkpoint from another adapter and the primary is healthy", async () => {
    const parentRunId = randomUUID();
    const { agent, runs } = await seed(db, crossAdapterConfig, {
      retryOfRunId: parentRunId,
      runContext: () => continuationContext(parentRunId, "pi_local", { fallbackAdapterType: "pi_local" }),
    });
    const decision = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });
    expect(decision).toEqual({ kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" });
    expect((await runRow(db, runs[0].id))?.contextSnapshot).toMatchObject({ providerBlockSubstitution: parentRunId });
  });
  it("strips a continuation of a substituted run onto the healthy primary when the checkpoint matches", async () => {
    const parentRunId = randomUUID();
    const { agent, runs } = await seed(db, withFallbackConfig, {
      retryOfRunId: parentRunId, runContext: () => continuationContext(parentRunId, "claude_local"),
    });
    const decision = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });
    expect(decision.kind).toBe("proceed");
    const context = (await runRow(db, runs[0].id))?.contextSnapshot as Record<string, unknown>;
    expect(context.providerBlockSubstitution).toBeUndefined();
    expect(context.fallbackProvider).toBeUndefined();
    expect(context.turnBudgetContinuationCheckpoint).toBeTruthy();
  });
  it("re-stamps a continuation of a substituted run with its own id while the primary is still blocked", async () => {
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    const parentRunId = randomUUID();
    const { agent, runs } = await seed(db, withFallbackConfig, {
      retryOfRunId: parentRunId, runContext: () => continuationContext(parentRunId, "claude_local"),
    });
    const decision = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });
    expect(decision.kind).toBe("proceed");
    const context = (await runRow(db, runs[0].id))?.contextSnapshot as Record<string, unknown>;
    expect(context.providerBlockSubstitution).toBe(runs[0].id);
    expect(context.fallbackAttempt).toBe(1);
  });
  it("admits exactly one of two pinned runs after the pinned target's hold expires", async () => {
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PINNED_KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    const { agent, runs } = await seed(db, withFallbackConfig, {
      runCount: 2, issueOverrides: { adapterConfig: { model: "pinned-model" } },
    });
    const first = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });
    const second = await resolveBlockedPrimaryClaim({ db, run: runs[1], agent });
    expect(first.kind).toBe("proceed");
    if (first.kind === "proceed") expect(first.probeAcquired).toBe(true);
    expect(second).toEqual({ kind: "wait", reason: "provider_probe_in_flight" });
  });
  it("strips the substitution stamp when a pin is added after substitution so the pin wins", async () => {
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    const { agent, runs } = await seed(db, withFallbackConfig, {
      issueOverrides: { adapterConfig: { model: "pinned-model" } },
      runContext: (runId) => inheritedSubstitutionContext(runId),
    });
    const decision = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });
    expect(decision.kind).toBe("proceed");
    const context = (await runRow(db, runs[0].id))?.contextSnapshot as Record<string, unknown>;
    expect(context.providerBlockSubstitution).toBeUndefined();
    expect(context.fallbackModel).toBeUndefined();
  });
  it("releases the probe lease when the adapter throws during the run", async () => {
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    executeSpy.mockImplementation(() => Promise.reject(new Error("adapter exploded")));
    const { agentId, runs } = await seed(db, noFallbackConfig);
    await heartbeatService(db).resumeQueuedRuns(agentId);
    await waitFor(() => (globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, "other-run") === "admitted" ? true : null),
      "probe release after adapter exception");
    expect((await runRow(db, runs[0].id))?.status).toBe("failed");
  });
  it("blocks a provider-less stale-timeout fallback candidate under the inherited provider key", async () => {
    globalUsageLimitGate.recordProviderUnavailable(
      { adapterType: "claude_local", provider: "anthropic", model: "glm-fallback-model" },
      { reason: "entitlement" },
    );
    const { agent, runs } = await seed(db, providerlessFallbackConfig);
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runs[0].id));
    const running = await runRow(db, runs[0].id);
    const enqueueSpy = vi.fn(async () => ({ id: randomUUID() }));
    const deps = {
      db,
      appendRunEvent: async () => {}, nextRunEventSeq: async () => 1,
      setRunStatus: async (_id: string, status: string, patch: Record<string, unknown>) => ({ ...running, ...patch, status }),
      setWakeupStatus: async () => {}, recordQueueTransitionEvent: async (input: unknown) => input,
      publishHeartbeatRunStatus: () => {},
      getAgent: async () => agent, getRun: async (runId: string) => runRow(db, runId),
      enqueueAdapterFallbackRun: enqueueSpy, retryEnqueueDeps: {},
      releaseIssueExecutionAndPromote: async () => ({}), settleHeartbeatAfterExecution: async () => ({}),
      finalizeAgentStatus: async () => ({}), startNextQueuedRunForAgent: async () => ({}),
      wikiSvc: { recordFailure: async () => {} },
    } as unknown as HeartbeatOrphanReaperDeps;
    const { reaped } = await recoverExecutionStaleTimeoutRun(deps, {
      run: running!, now: new Date(), activeExecutionTimeoutMs: 0, hasActiveExecution: false,
      trackedProcess: null, staleBudget: { timeoutMs: 60_000 },
    });

    expect(reaped).toBe(true);
    expect(enqueueSpy).not.toHaveBeenCalled();
  });
});
