// [PROVIDER-OUTAGE-FAILOVER S2a] blocked-primary 클레임 전환을 검증한다(실제 claim 경로).
// - 1차 target 이 게이트에 막히고 healthy 폴백이 있으면 실패 run 없이 폴백으로 바로 시작한다
//   (providerBlockSubstitution 스탬프 + adapter_fallback 과 동일한 런타임 메타데이터).
// - 모든 target 이 막히거나 이슈 오버라이드가 run 을 고정하면 기다린다(queued 유지).
// - 일반 adapter_failed 홀드는 전환하지 않고, 홀드 만료 후에는 1차로 돌아간다.
// - 진짜 폴백 런은 자기 target 이 막혀도 재전환(루프)하지 않는다.
// - 크로스 어댑터 대체는 1차의 agentRuntimeState 세션을 받거나 덮어쓰지 않는다.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRuntimeState, agents, companies, createDb, heartbeatRuns, instanceSettings, issues, type Db } from "@paperwork/db";
import { heartbeatService } from "../services/heartbeat.ts";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";

const executeSpy = vi.fn();
const capturedConfigs: Array<Record<string, unknown>> = [];
const capturedRuntimes: Array<{ sessionId: unknown }> = [];
const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

const PRIMARY_KEY = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const FALLBACK_KEY = { adapterType: "claude_local", provider: "zhipu", model: "glm-5.3-flash" };

function successfulAdapterResult() {
  return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, usage: null, provider: "test", model: "test-model", resultJson: null, runtimeServices: [] };
}

async function waitForRunTerminal(heartbeat: ReturnType<typeof heartbeatService>, runId: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && run.status !== "queued" && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for run ${runId} to finish`);
}

async function waitForRunStatus(db: Db, runId: string, status: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    if (run?.status === status) return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0] ?? null;
}

async function seed(db: Db, adapterConfig: Record<string, unknown>, issueOverrides?: Record<string, unknown>) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const suffix = companyId.slice(0, 8);
  await db.insert(companies).values({ id: companyId, name: "Blocked primary co", issuePrefix: `BP${suffix.replace(/-/g, "")}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: agentId, companyId, name: "Blocked runner", role: "engineer", status: "active", adapterType: "claude_local", adapterConfig, runtimeConfig: {}, permissions: {} });
  await db.insert(issues).values({ id: issueId, companyId, identifier: `BP-${suffix}`, title: "Blocked primary", status: "todo", assigneeAgentId: agentId, ...(issueOverrides ? { assigneeAdapterOverrides: issueOverrides } : {}) });
  return { companyId, agentId, issueId };
}

async function invokeAndWait(db: Db, agentId: string, issueId: string, context: Record<string, unknown> = {}) {
  const heartbeat = heartbeatService(db);
  const run = await heartbeat.invoke(agentId, "assignment", { taskKey: `issue:${issueId}`, issueId, wakeReason: "assignment", ...context }, "system", { actorType: "system", actorId: "test-suite" });
  expect(run).toBeTruthy();
  return { heartbeat, runId: run!.id, finalized: await waitForRunTerminal(heartbeat, run!.id) };
}

describe("blocked-primary claim substitution", () => {
  let db!: Db;
  let instance: EmbeddedPostgresInstance | null = null;
  let dataDir = "";

  beforeAll(async () => {
    const started = await startTempDatabase();
    db = createDb(started.connectionString);
    instance = started.instance;
    dataDir = started.dataDir;
    process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "blocked-primary-test";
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
    capturedConfigs.length = 0;
    capturedRuntimes.length = 0;
    globalUsageLimitGate.clear();
    globalProviderPacingTracker.clear();
  });
  afterEach(() => executeSpy.mockReset());

  const adapterConfig = {
    command: "claude",
    provider: "anthropic",
    model: "claude-primary-model",
    fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] },
  };

  it("starts on the healthy fallback with zero failed runs while the primary is blocked", async () => {
    executeSpy.mockImplementationOnce(async ({ config, runtime }) => {
      capturedConfigs.push(structuredClone(config) as Record<string, unknown>);
      capturedRuntimes.push({ sessionId: runtime?.sessionId ?? null });
      return successfulAdapterResult();
    });
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "quota_exhausted", resetsAtMs: Date.now() + 3_600_000 });
    globalProviderPacingTracker.tripQuotaCircuitUntil(PRIMARY_KEY, Date.now() + 3_600_000, "test");

    const { agentId, issueId } = await seed(db, adapterConfig);
    const { runId, finalized } = await invokeAndWait(db, agentId, issueId);

    expect(finalized.status).toBe("succeeded");
    expect(finalized.id).toBe(runId);
    const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toHaveLength(1); // zero failed runs — no failed predecessor
    expect(finalized.contextSnapshot).toMatchObject({
      providerBlockSubstitution: runId,
      fallbackReason: "provider_block_substitution",
      fallbackProvider: "zhipu",
      fallbackModel: "glm-5.3-flash",
      fallbackAttempt: 1,
      fallbackCandidateIndex: 0,
    });
    expect(capturedConfigs[0]).toMatchObject({ command: "claude", provider: "zhipu", model: "glm-5.3-flash" });
  });

  it("an ordinary adapter_failed hold does not divert the run", async () => {
    executeSpy.mockImplementationOnce(async ({ config }) => {
      capturedConfigs.push(structuredClone(config) as Record<string, unknown>);
      return successfulAdapterResult();
    });
    globalUsageLimitGate.recordProviderFailure(PRIMARY_KEY, { reason: "adapter_failed" });

    const { agentId, issueId } = await seed(db, adapterConfig);
    const { runId, finalized } = await invokeAndWait(db, agentId, issueId);

    expect(finalized.status).toBe("succeeded");
    expect(finalized.contextSnapshot).not.toHaveProperty("providerBlockSubstitution");
    expect(capturedConfigs[0]).toMatchObject({ provider: "anthropic", model: "claude-primary-model" });
    expect(runId).toBe(finalized.id);
  });

  it("waits (stays queued) when every configured target is blocked", async () => {
    executeSpy.mockImplementation(async () => successfulAdapterResult());
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    globalUsageLimitGate.recordProviderUnavailable(FALLBACK_KEY, { reason: "entitlement" });

    const { agentId, issueId } = await seed(db, adapterConfig);
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(agentId, "assignment", { taskKey: `issue:${issueId}`, issueId, wakeReason: "assignment" }, "system", { actorType: "system", actorId: "test-suite" });
    const queued = await waitForRunStatus(db, run!.id, "queued");
    expect(queued?.status).toBe("queued");
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("waits instead of substituting when an issue provider/model/command override pins the run", async () => {
    executeSpy.mockImplementation(async () => successfulAdapterResult());
    globalUsageLimitGate.recordProviderUnavailable(
      { adapterType: "claude_local", provider: "anthropic", model: "pinned-model" },
      { reason: "entitlement" },
    );
    const { agentId, issueId } = await seed(db, adapterConfig, { adapterConfig: { model: "pinned-model" } });
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(agentId, "assignment", { taskKey: `issue:${issueId}`, issueId, wakeReason: "assignment" }, "system", { actorType: "system", actorId: "test-suite" });
    const queued = await waitForRunStatus(db, run!.id, "queued");
    expect(queued?.status).toBe("queued");
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("returns to the primary after the hold expires and success clears the block", async () => {
    executeSpy.mockImplementationOnce(async ({ config }) => {
      capturedConfigs.push(structuredClone(config) as Record<string, unknown>);
      return successfulAdapterResult();
    });
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });

    const { agentId, issueId } = await seed(db, adapterConfig);
    const { runId, finalized } = await invokeAndWait(db, agentId, issueId);

    expect(finalized.status).toBe("succeeded");
    expect(capturedConfigs[0]).toMatchObject({ provider: "anthropic", model: "claude-primary-model" });
    expect(finalized.contextSnapshot).not.toHaveProperty("providerBlockSubstitution");
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY_KEY).unavailable).toBe(false);
    expect(globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, `probe-after-${runId}`)).toBe("open");
  });

  it("a run already on a real adapter_fallback does not loop to another candidate when its target blocks", async () => {
    executeSpy.mockImplementation(async () => successfulAdapterResult());
    const config = {
      command: "claude",
      provider: "anthropic",
      model: "claude-primary-model",
      fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }, { provider: "openai", model: "gpt-5.4-mini" }] },
    };
    const { companyId, agentId } = await seed(db, config);
    const parentRunId = randomUUID();
    const fallbackRunId = randomUUID();
    const stale = new Date(Date.now() - 60_000);
    await db.insert(heartbeatRuns).values({
      id: parentRunId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system", status: "failed",
      errorCode: "provider_quota_exhausted", error: "quota", contextSnapshot: {}, createdAt: stale, updatedAt: stale,
    });
    await db.insert(heartbeatRuns).values({
      id: fallbackRunId, companyId, agentId, invocationSource: "automation", triggerDetail: "system", status: "queued",
      contextSnapshot: { wakeReason: "adapter_fallback", fallbackOfRunId: parentRunId, fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash", fallbackAttempt: 1 },
      retryOfRunId: parentRunId, createdAt: stale, updatedAt: stale,
    });
    globalUsageLimitGate.recordProviderUnavailable(FALLBACK_KEY, { reason: "entitlement" });

    await heartbeatService(db).resumeQueuedRuns(agentId);
    const queued = await waitForRunStatus(db, fallbackRunId, "queued");
    expect(queued?.status).toBe("queued");
    expect((queued?.contextSnapshot as Record<string, unknown>).providerBlockSubstitution).toBeUndefined();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("a cross-adapter substitute neither receives nor overwrites the primary agentRuntimeState session", async () => {
    executeSpy.mockImplementationOnce(async ({ config, runtime }) => {
      capturedConfigs.push(structuredClone(config) as Record<string, unknown>);
      capturedRuntimes.push({ sessionId: runtime?.sessionId ?? null });
      return successfulAdapterResult();
    });
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    const crossAdapterConfig = {
      command: "claude",
      provider: "anthropic",
      model: "claude-primary-model",
      fallback: { order: [{ adapterType: "pi_local", provider: "zhipu", model: "glm-5.3-flash" }] },
    };
    const { companyId, agentId } = await seed(db, crossAdapterConfig);
    await db.insert(agentRuntimeState).values({ agentId, companyId, adapterType: "claude_local", stateJson: {}, sessionId: "primary-session" });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(agentId, "timer", { wakeReason: "heartbeat_timer" }, "system", { actorType: "system", actorId: "test-suite" });
    const finalized = await waitForRunTerminal(heartbeat, run!.id);

    expect(finalized.status).toBe("succeeded");
    expect(finalized.contextSnapshot).toMatchObject({ providerBlockSubstitution: run!.id, fallbackAdapterType: "pi_local" });
    expect(capturedConfigs[0]).toMatchObject({ provider: "zhipu", model: "glm-5.3-flash", adapterType: "pi_local" });
    expect(capturedRuntimes[0]?.sessionId).toBeNull();
    const [runtimeState] = await db.select().from(agentRuntimeState).where(and(eq(agentRuntimeState.agentId, agentId)));
    expect(runtimeState?.sessionId).toBe("primary-session");
  });
});
