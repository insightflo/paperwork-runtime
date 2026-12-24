// [PROVIDER-OUTAGE-FAILOVER rework r5] 완료 outcome 기록 키(usage-limit gate + provider pacing)는
// 이 run 이 실제 실행한 target 만 따른다(rework 5 rows 15-17).
// - row 15: 진짜 폴백 run(B)의 same-run 재시도 child(상속 fallback 필드 + retry wakeReason, 폴백 아님)가
//   1차(A)에서 계정 수준 장애로 실패하면 홀드/서킷은 A 에만 기록된다. B 는 열려 있어 다음 queued run 은
//   B 로 대체 실행된다(실제 클레임/실행 경로).
// - row 16: 같은 child 가 A 에서 성공하면 A 의 홀드/tombstone/프로브 리스·서킷만 지우고
//   B 의 기존 홀드·서킷은 유지한다.
// - row 17: 진짜 adapter_fallback / own-stamp substitution / 유효 turn-budget continuation 은
//   오늘처럼 B 로 기록된다(provider-less B 항목은 설정 provider 로 폴백, 클레임 쪽 키와 동일).
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, instanceSettings, issues, type Db } from "@paperwork/db";
import { heartbeatService } from "../services/heartbeat.ts";
import { globalUsageLimitGate, type UsageLimitKey } from "../services/usage-limit-gate.js";
import { globalProviderPacingTracker, resolveProviderOutcomePacingKey } from "../services/heartbeat-provider-pacing-tracker.js";
import {
  TURN_BUDGET_CONTINUATION_FALLBACK_RUN_ID_KEY,
  applyAdapterFallbackRuntimeConfig,
  isValidAdapterFallbackRetryRun,
  resolveAdapterFallbackAdapterType,
} from "../services/heartbeat-adapter-fallback.js";
import { TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY } from "../services/heartbeat-retry-context.js";
import { buildProviderUnavailableTargetKey } from "../services/provider-unavailable.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";

const executeSpy = vi.fn();
const capturedConfigs: Array<Record<string, unknown>> = [];
const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

const PRIMARY_KEY: UsageLimitKey = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const FALLBACK_KEY: UsageLimitKey = { adapterType: "claude_local", provider: "zhipu", model: "glm-5.3-flash" };
const AGENT_CONFIG = { command: "claude", provider: "anthropic", model: "claude-primary-model" };
const ADAPTER_CONFIG = { ...AGENT_CONFIG, fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] } };
type RunRow = typeof heartbeatRuns.$inferSelect;
const runRow = (id: string, retryOfRunId: string | null) => ({ id, retryOfRunId }) as unknown as RunRow;

function successfulAdapterResult() {
  return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, usage: null, provider: "test", model: "test-model", resultJson: null, runtimeServices: [] };
}
// [provider-reset-timezone stage 1] 스탬프는 같은 UTC instant 에 명시적 Z 를 초 뒤에 붙인다 —
//   zone-less 기본 해석이 바뀌어도 이 fixture 들의 instant 는 변하지 않는다(assertion 불변).
const futureResetStamp = (minutesAhead: number) => {
  const d = new Date(Date.now() + minutesAhead * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
};
// 라이브 쿼터 사고 재생(명시 reset 이 15분 초과 남음 → provider_unavailable:quota_exhausted).
// "429" 토큰은 의도적으로 뺐다: 429 과부하 분류가 후속 providerBackoff child 를 남겨 헤드-of-큐
// 스케줄링(r4 follow-up)과 얽혀 이 테스트를 플래키하게 만든다. 분류/홀드/서킷 경로는 동일하다.
const LIVE_QUOTA_ERROR = `Error: Weekly/Monthly Limit Exhausted. Your limit will reset at ${futureResetStamp(120)}`;
const quotaFailure = () => ({ ...successfulAdapterResult(), exitCode: 1, errorMessage: LIVE_QUOTA_ERROR, errorCode: "adapter_failed" });
const captureConfig = async (input: { config: Record<string, unknown> }) => {
  capturedConfigs.push(structuredClone(input.config) as Record<string, unknown>);
  return successfulAdapterResult();
};

async function waitForRunTerminal(heartbeat: ReturnType<typeof heartbeatService>, runId: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && run.status !== "queued" && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for run ${runId} to finish`);
}

async function seed(db: Db) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const suffix = companyId.slice(0, 8);
  await db.insert(companies).values({ id: companyId, name: "R5 outcome key co", issuePrefix: `R5${suffix.replace(/-/g, "")}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: agentId, companyId, name: "R5 runner", role: "engineer", status: "active", adapterType: "claude_local", adapterConfig: ADAPTER_CONFIG, runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } }, permissions: {} });
  await db.insert(issues).values({ id: issueId, companyId, identifier: `R5-${suffix}`, title: "R5 issue", status: "todo", assigneeAgentId: agentId });
  return { companyId, agentId, issueId };
}

/** 진짜 adapter_fallback run(B, transient 실패)과 그 same-run 재시도 child(queued, 상속 fallback 필드)를 심는다. */
async function seedFallbackRetryChild(db: Db, companyId: string, agentId: string, issueId: string) {
  const taskKey = `issue:${issueId}`;
  const base = Date.now();
  const originalRunId = randomUUID();
  const fallbackRunId = randomUUID();
  const childRunId = randomUUID();
  const row = (id: string, status: string, retryOfRunId: string | null, context: Record<string, unknown>, createdAt: number) => ({
    id, companyId, agentId, issueId, invocationSource: "automation", triggerDetail: "system", status, retryOfRunId,
    contextSnapshot: context, createdAt: new Date(createdAt), updatedAt: new Date(createdAt),
  });
  await db.insert(heartbeatRuns).values([
    row(originalRunId, "failed", null, { taskKey, issueId, wakeReason: "assignment" }, base - 3000),
    row(fallbackRunId, "failed", originalRunId, {
      taskKey, issueId, wakeReason: "adapter_fallback", fallbackOfRunId: originalRunId,
      fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash", fallbackAttempt: 1, fallbackCandidateIndex: 0,
    }, base - 2000),
    row(childRunId, "queued", fallbackRunId, {
      taskKey, issueId, wakeReason: "process_lost_retry", retryReason: "process_lost", fallbackOfRunId: originalRunId,
      fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash", fallbackAttempt: 1, fallbackCandidateIndex: 0,
    }, base - 1000),
  ]);
  return childRunId;
}

async function invokeOnNewIssue(db: Db, heartbeat: ReturnType<typeof heartbeatService>, companyId: string, agentId: string) {
  const issueId = randomUUID();
  await db.insert(issues).values({ id: issueId, companyId, identifier: `R5-${randomUUID().slice(0, 8)}`, title: "R5 second issue", status: "todo", assigneeAgentId: agentId });
  const run = await heartbeat.invoke(agentId, "assignment", { taskKey: `issue:${issueId}`, issueId, wakeReason: "assignment" }, "system", { actorType: "system", actorId: "test-suite" });
  expect(run).toBeTruthy();
  return waitForRunTerminal(heartbeat, run!.id);
}

describe("r5 outcome target key (rows 15-16, real completion path)", () => {
  let db!: Db;
  let instance: EmbeddedPostgresInstance | null = null;
  let dataDir = "";

  beforeAll(async () => {
    const started = await startTempDatabase();
    db = createDb(started.connectionString);
    instance = started.instance;
    dataDir = started.dataDir;
    process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "r5-outcome-key-test";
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
    globalUsageLimitGate.clear();
    globalProviderPacingTracker.clear();
  });

  it("row 15: retry child of a genuine fallback run fails on the primary — hold/circuit land on A only; the next queued run starts on B", async () => {
    executeSpy
      .mockImplementationOnce(async (input: { config: Record<string, unknown> }) => {
        capturedConfigs.push(structuredClone(input.config) as Record<string, unknown>);
        return quotaFailure();
      })
      .mockImplementationOnce(captureConfig);
    const { companyId, agentId, issueId } = await seed(db);
    const childRunId = await seedFallbackRetryChild(db, companyId, agentId, issueId);
    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns(agentId);
    const child = await waitForRunTerminal(heartbeat, childRunId);
    expect(child.status).toBe("failed");
    expect(capturedConfigs[0]).toMatchObject({ provider: "anthropic", model: "claude-primary-model" }); // child executed on primary A

    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY_KEY).unavailable).toBe(true); // outage hold on A only
    expect(globalUsageLimitGate.isProviderUnavailable(FALLBACK_KEY).unavailable).toBe(false); // B stays open
    expect(globalProviderPacingTracker.getQuotaCircuit(PRIMARY_KEY)).not.toBeNull(); // quota circuit on A
    expect(globalProviderPacingTracker.getQuotaCircuit(FALLBACK_KEY)).toBeNull(); // no circuit on B

    const second = await invokeOnNewIssue(db, heartbeat, companyId, agentId);
    expect(second.status).toBe("succeeded");
    expect(second.contextSnapshot).toMatchObject({ providerBlockSubstitution: second.id, fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash" });
    expect(capturedConfigs[1]).toMatchObject({ provider: "zhipu", model: "glm-5.3-flash" }); // really started on B
  });

  it("row 16: the same child succeeds on the primary — A's hold/tombstone/lease and circuit clear, B's survive", async () => {
    // 1차(A)는 만료된 unavailable tombstone — child 클레임이 A 프로브 리스를 잡은 뒤 1차로 실행된다.
    const expiredAt = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: expiredAt, resetsAtMs: expiredAt + 60_000 });
    executeSpy.mockImplementationOnce(async (input: { config: Record<string, unknown> }) => {
      capturedConfigs.push(structuredClone(input.config) as Record<string, unknown>);
      // 이 run 실행 중: B 가 다른 run 의 계정 수준 장애로 막히고 양쪽 서킷이 걸린 상황을 만든다.
      globalUsageLimitGate.recordProviderUnavailable(FALLBACK_KEY, { reason: "quota_exhausted", resetsAtMs: Date.now() + 3_600_000 });
      globalProviderPacingTracker.tripQuotaCircuitUntil(PRIMARY_KEY, Date.now() + 3_600_000, "test");
      globalProviderPacingTracker.tripQuotaCircuitUntil(FALLBACK_KEY, Date.now() + 3_600_000, "test");
      return successfulAdapterResult();
    });
    const { companyId, agentId, issueId } = await seed(db);
    const childRunId = await seedFallbackRetryChild(db, companyId, agentId, issueId);
    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns(agentId);
    const child = await waitForRunTerminal(heartbeat, childRunId);
    expect(child.status).toBe("succeeded");
    expect(capturedConfigs[0]).toMatchObject({ provider: "anthropic", model: "claude-primary-model" }); // child executed on primary A

    expect(globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, `probe-after-${child.id}`)).toBe("open"); // A entry/tombstone/lease fully cleared
    expect(globalUsageLimitGate.isProviderUnavailable(FALLBACK_KEY).unavailable).toBe(true); // B hold untouched
    expect(globalProviderPacingTracker.getQuotaCircuit(PRIMARY_KEY)).toBeNull(); // A circuit cleared
    expect(globalProviderPacingTracker.getQuotaCircuit(FALLBACK_KEY)).not.toBeNull(); // B circuit survives
  });
});

describe("r5 row 17: valid fallback lineages keep the outcome key on B (helper level)", () => {
  const executedGateKey = (run: RunRow, context: Record<string, unknown>) => {
    const runtimeConfig = applyAdapterFallbackRuntimeConfig({ run, context, config: { ...AGENT_CONFIG }, defaultAdapterType: "claude_local" });
    const adapterType = resolveAdapterFallbackAdapterType({ run, context, defaultAdapterType: "claude_local" });
    return buildProviderUnavailableTargetKey({ adapterType, config: { provider: runtimeConfig.provider, model: runtimeConfig.model } });
  };
  const claimSideKey = (context: Record<string, unknown>) => buildProviderUnavailableTargetKey({
    adapterType: "claude_local",
    entry: { provider: context.fallbackProvider, model: context.fallbackModel },
    config: AGENT_CONFIG,
  });

  it("genuine adapter_fallback, own-stamp substitution and valid turn-budget continuation record under B", () => {
    const shapes: Array<{ run: RunRow; context: Record<string, unknown> }> = [
      { run: runRow("child-a", "parent-1"), context: { wakeReason: "adapter_fallback", fallbackOfRunId: "parent-1", fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash" } },
      { run: runRow("child-b", null), context: { providerBlockSubstitution: "child-b", fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash" } },
      { run: runRow("child-c", "parent-1"), context: { [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: "parent-1", [TURN_BUDGET_CONTINUATION_FALLBACK_RUN_ID_KEY]: "parent-1", fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash" } },
    ];
    for (const { run, context } of shapes) {
      expect(isValidAdapterFallbackRetryRun({ run, context })).toBe(true);
      const key = executedGateKey(run, context);
      expect(key).toEqual(FALLBACK_KEY);
      expect(claimSideKey(context)).toEqual(key);
    }
  });

  it("a B entry without provider falls back to the configured provider (same key as the claim side)", () => {
    const run = runRow("child-d", "parent-1");
    const context = { wakeReason: "adapter_fallback", fallbackOfRunId: "parent-1", fallbackModel: "glm-5.3-no-provider" };
    expect(executedGateKey(run, context)).toEqual({ adapterType: "claude_local", provider: "anthropic", model: "glm-5.3-no-provider" });
    expect(claimSideKey(context)).toEqual(executedGateKey(run, context));
  });

  it("pacing outcome keys: valid fallback runs keep today's pacing key; inherited-field non-fallback runs divert to the executed key", () => {
    const pacingKey = { adapterType: "claude_local", provider: "zhipu", model: "glm-5.3-flash" };
    const inherited = { fallbackProvider: "zhipu", fallbackModel: "glm-5.3-flash" };
    // 유효 폴백 run(또는 폴백 필드 없음)은 오늘과 같은 pacingKey 그대로(B).
    expect(resolveProviderOutcomePacingKey({ context: inherited, fallbackRetryRun: true, executedTargetKey: PRIMARY_KEY, pacingKey })).toEqual(pacingKey);
    expect(resolveProviderOutcomePacingKey({ context: {}, fallbackRetryRun: false, executedTargetKey: PRIMARY_KEY, pacingKey })).toEqual(pacingKey);
    // 상속 폴백 필드 + 유효 스탬프 없음(재시도 child)은 실행한 1차 키(A)로 보낸다.
    expect(resolveProviderOutcomePacingKey({ context: inherited, fallbackRetryRun: false, executedTargetKey: PRIMARY_KEY, pacingKey })).toEqual(PRIMARY_KEY);
  });
});
