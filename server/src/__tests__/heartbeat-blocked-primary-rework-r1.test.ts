// [PROVIDER-OUTAGE-FAILOVER rework r1] 리드 리뷰가 지목한 회귀 세 건의 계약:
// - provider-less 폴백 후보는 (entry.provider ?? config.provider) 블록 키로 자기 차단을 찾는다
//   (클레임 호출부 + 실패 폴백 호출부). 게이트 홀드 보존 계약은 usage-limit-gate-unavailable-hold.test.ts.
// - turn-budget checkpoint 어댑터가 후보와 다르면 대체하지 않고 기다린다.
// - 만료 후 실제 클레임 경로가 정확히 하나만 재입장시키고, strip 직후 거부된 클레임은
//   프로브 리스를 반납한다(리스가 15분 붙잡히지 않게).
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, instanceSettings, issues, type Db } from "@paperwork/db";
import { makeTurnBudgetContinuationCheckpoint } from "@paperwork/adapter-utils";
import { heartbeatService } from "../services/heartbeat.ts";
import { resolveBlockedPrimaryClaim } from "../services/heartbeat-blocked-primary.js";
import { hasHealthyFailureAdapterFallbackCandidate } from "../services/heartbeat-failure-fallback.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";

const executeSpy = vi.fn();
const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

const PRIMARY_KEY = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const PROVIDERLESS_KEY = { adapterType: "claude_local", provider: "anthropic", model: "glm-fallback-model" };
const withFallbackConfig = {
  command: "claude", provider: "anthropic", model: "claude-primary-model",
  fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] },
};
const providerlessFallbackConfig = {
  command: "claude", provider: "anthropic", model: "claude-primary-model",
  fallback: { order: [{ model: "glm-fallback-model" }] },
};

function successfulAdapterResult() {
  return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, usage: null, provider: "test", model: "test-model", resultJson: null, runtimeServices: [] };
}

async function waitForTruthy<T>(probe: () => T | null | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function waitForRunRow(db: Db, runId: string, predicate: (run: typeof heartbeatRuns.$inferSelect) => boolean) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    if (run && predicate(run)) return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

async function seed(db: Db, adapterConfig: Record<string, unknown>, opts: {
  runCount?: number;
  runtimeConfig?: Record<string, unknown>;
  runContext?: (runId: string, index: number) => Record<string, unknown>;
} = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const suffix = companyId.slice(0, 8);
  const base = Date.now();
  await db.insert(companies).values({ id: companyId, name: "Rework r1 co", issuePrefix: `R1${suffix.replace(/-/g, "")}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Rework runner", role: "engineer", status: "active",
    adapterType: "claude_local", adapterConfig, runtimeConfig: opts.runtimeConfig ?? {}, permissions: {},
  });
  for (let index = 0; index < (opts.runCount ?? 1); index += 1) {
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, identifier: `R1-${suffix}-${index}`, title: `Rework issue ${index}`, status: "todo", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, issueId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
      contextSnapshot: { taskKey: `issue:${issueId}`, issueId, ...(opts.runContext ? opts.runContext(runId, index) : {}) },
      createdAt: new Date(base + index * 1000), updatedAt: new Date(base + index * 1000),
    });
  }
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)).orderBy(heartbeatRuns.createdAt);
  return { agent, runs, agentId };
}

describe("blocked-primary rework r1", () => {
  let db!: Db;
  let instance: EmbeddedPostgresInstance | null = null;
  let dataDir = "";

  beforeAll(async () => {
    const started = await startTempDatabase();
    db = createDb(started.connectionString);
    instance = started.instance;
    dataDir = started.dataDir;
    process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "rework-r1-test";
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
  afterEach(() => executeSpy.mockReset());

  it("claim call site: waits when the only provider-less candidate is blocked under the inherited provider", async () => {
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    globalUsageLimitGate.recordProviderUnavailable(PROVIDERLESS_KEY, { reason: "entitlement" });
    const { agent, runs } = await seed(db, providerlessFallbackConfig);

    const decision = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });

    expect(decision).toEqual({ kind: "wait", reason: "provider_unavailable_all_targets_blocked" });
  });

  it("failure-fallback call site: a provider-less candidate blocked under the inherited provider is not healthy", () => {
    const agent = {
      id: randomUUID(), companyId: randomUUID(), adapterType: "claude_local",
      adapterConfig: providerlessFallbackConfig, runtimeConfig: {}, status: "active",
    } as unknown as typeof agents.$inferSelect;
    const finalizedRun = {
      id: randomUUID(), companyId: agent.companyId, agentId: agent.id, retryOfRunId: null, contextSnapshot: {},
      errorCode: "adapter_failed", error: "boom", stdoutExcerpt: null, stderrExcerpt: null, resultJson: null, usageJson: null,
    } as unknown as typeof heartbeatRuns.$inferSelect;
    expect(hasHealthyFailureAdapterFallbackCandidate(finalizedRun, agent)).toBe(true);

    globalUsageLimitGate.recordProviderUnavailable(PROVIDERLESS_KEY, { reason: "entitlement" });

    expect(hasHealthyFailureAdapterFallbackCandidate(finalizedRun, agent)).toBe(false);
  });

  it("waits instead of substituting when the turn-budget checkpoint adapterType differs from the candidate", async () => {
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    const checkpoint = makeTurnBudgetContinuationCheckpoint({ adapterType: "claude_local", sessionId: "sess-r1" });
    expect(checkpoint).not.toBeNull();
    const crossAdapterConfig = {
      command: "claude", provider: "anthropic", model: "claude-primary-model",
      fallback: { order: [{ adapterType: "pi_local", model: "glm-5.3-flash" }] },
    };
    const { agent, runs } = await seed(db, crossAdapterConfig, { runContext: () => ({ turnBudgetContinuationCheckpoint: checkpoint }) });

    const decision = await resolveBlockedPrimaryClaim({ db, run: runs[0], agent });

    expect(decision).toEqual({ kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" });
  });

  it("admits exactly one of two queued runs through the real claim path after expiry", async () => {
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    const deferred: { resolve: ((value: ReturnType<typeof successfulAdapterResult>) => void) | null } = { resolve: null };
    executeSpy.mockImplementation(async () => successfulAdapterResult());
    executeSpy.mockImplementationOnce(() => new Promise((resolve) => { deferred.resolve = resolve; }));
    const { agentId, runs } = await seed(db, withFallbackConfig, { runCount: 2, runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } } });

    await heartbeatService(db).resumeQueuedRuns(agentId);

    await waitForTruthy(() => deferred.resolve, "first run adapter start");
    expect((await waitForRunRow(db, runs[0].id, (run) => run.status === "running")).status).toBe("running");
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runs[1].id)))[0]?.status).toBe("queued");
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, "third-run")).toBe("wait");

    deferred.resolve?.(successfulAdapterResult());
    expect((await waitForRunRow(db, runs[0].id, (run) => run.status === "succeeded")).status).toBe("succeeded");
    // 성공 정산이 블록과 리스를 해제한다: 남은 queued run 이 이어서 1차로 실행된다.
    expect((await waitForRunRow(db, runs[1].id, (run) => run.status === "succeeded")).status).toBe("succeeded");
    expect(globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, "third-run")).toBe("open");
  });

  it("releases the probe when the claim is refused right after stripping the substitution stamp", async () => {
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    globalProviderPacingTracker.tripQuotaCircuitUntil(PRIMARY_KEY, Date.now() + 60_000, "test");
    const { agentId, runs } = await seed(db, withFallbackConfig, {
      runContext: (runId) => ({
        providerBlockSubstitution: runId, fallbackReason: "provider_block_substitution",
        fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash", fallbackAttempt: 1, fallbackCandidateIndex: 0,
      }),
    });

    await heartbeatService(db).resumeQueuedRuns(agentId);

    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runs[0].id));
    expect(row?.status).toBe("queued");
    expect((row?.contextSnapshot as Record<string, unknown>).providerBlockSubstitution).toBeUndefined();
    expect(executeSpy).not.toHaveBeenCalled();
    expect(globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, "other-run")).toBe("admitted");
  });
});
