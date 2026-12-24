// [PROVIDER-OUTAGE-FAILOVER S1b] 라이브 사고 메시지 재생으로 unavailable 즉시 폴백을 검증한다.
// - 라이브 쿼터/자격 오류(원문 그대로) → 정확히 하나의 failed run, 그 다음 하나의 폴백 run.
//   같은-모델 재시도(adapter_failed_retry)와 과부하 백오프(providerBackoff child)는 건너뛴다.
// - 짧은(무리셋) 429 는 오늘의 durable 백오프를 그대로 유지하고 폴백 run 을 만들지 않는다.
// - unavailable 이어도 healthy 폴백 후보가 없으면 폴백을 큐잉하지 않는다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, instanceSettings, issues, type Db } from "@paperwork/db";
import { heartbeatService } from "../services/heartbeat.ts";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";

const executeSpy = vi.fn();
const capturedConfigs: Array<Record<string, unknown>> = [];
const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({
    supportsLocalAgentJwt: false,
    execute: executeSpy,
  })),
  runningProcesses: new Map(),
}));

// [provider-reset-timezone stage 1] 스탬프는 같은 UTC instant 에 명시적 Z 를 초 뒤에 붙인다 —
//   zone-less 기본 해석이 바뀌어도 이 fixture 들의 instant 는 변하지 않는다(assertion 불변).
const futureResetStamp = (minutesAhead: number) => {
  const d = new Date(Date.now() + minutesAhead * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
};
const LIVE_QUOTA_ERROR = `Error: 429 <http 429> Weekly/Monthly Limit Exhausted. Your limit will reset at ${futureResetStamp(120)}`;
const LIVE_ENTITLEMENT_ERROR = "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)";

function successfulAdapterResult() {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    usage: null,
    provider: "test",
    model: "test-model",
    resultJson: null,
    runtimeServices: [],
  };
}

function failedAdapterResult(overrides: Record<string, unknown> = {}) {
  return {
    ...successfulAdapterResult(),
    exitCode: 1,
    timedOut: false,
    errorMessage: "Adapter failed",
    errorCode: "adapter_failed",
    ...overrides,
  };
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

async function waitForChildRun(db: Db, parentRunId: string, predicate: (run: typeof heartbeatRuns.$inferSelect) => boolean) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const children = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, parentRunId));
    const match = children.find(predicate);
    if (match) return { children, match };
    if (Date.now() >= deadline) return { children, match: null };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function seedAgentWithIssue(db: Db, adapterConfig: Record<string, unknown>, identifier: string) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "Provider outage failover",
    issuePrefix: `PO${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Outage runner",
    role: "engineer",
    status: "active",
    adapterType: "claude_local",
    adapterConfig,
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    identifier,
    title: "Replay provider outage",
    status: "todo",
    assigneeAgentId: agentId,
  });
  return { agentId, issueId };
}

async function runOnce(heartbeat: ReturnType<typeof heartbeatService>, agentId: string, issueId: string) {
  const run = await heartbeat.invoke(
    agentId,
    "assignment",
    { taskKey: `issue:${issueId}`, issueId, wakeReason: "assignment" },
    "system",
    { actorType: "system", actorId: "test-suite" },
  );
  expect(run).toBeTruthy();
  return waitForRunTerminal(heartbeat, run!.id);
}

const PRIMARY_GATE_KEY = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };

describe("provider-unavailable failover (live error replay)", () => {
  let db!: Db;
  let instance: EmbeddedPostgresInstance | null = null;
  let dataDir = "";

  beforeAll(async () => {
    const started = await startTempDatabase();
    db = createDb(started.connectionString);
    instance = started.instance;
    dataDir = started.dataDir;
    process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = "provider-outage-test";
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

  afterEach(async () => {
    executeSpy.mockReset();
  });

  const fallbackAdapterConfig = {
    command: "claude",
    provider: "anthropic",
    model: "claude-primary-model",
    fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] },
  };

  it("replays the live weekly-limit quota error: one failed run, then a fallback run, no same-model retry or overload backoff", async () => {
    executeSpy
      .mockImplementationOnce(async () => failedAdapterResult({ errorMessage: LIVE_QUOTA_ERROR }))
      .mockImplementationOnce(async ({ config }) => {
        capturedConfigs.push(structuredClone(config) as Record<string, unknown>);
        return successfulAdapterResult();
      });

    const { agentId, issueId } = await seedAgentWithIssue(db, fallbackAdapterConfig, "PO-QUOTA-1");
    const heartbeat = heartbeatService(db);
    const finalized = await runOnce(heartbeat, agentId, issueId);

    expect(finalized.status).toBe("failed");
    expect(finalized.error).toContain("Weekly/Monthly Limit Exhausted");

    const { children, match: fallbackRun } = await waitForChildRun(
      db,
      finalized.id,
      (run) => (run.contextSnapshot as Record<string, unknown>).wakeReason === "adapter_fallback",
    );
    expect(fallbackRun).toBeTruthy();
    expect(children).toHaveLength(1);
    expect((fallbackRun!.contextSnapshot as Record<string, unknown>)).toMatchObject({
      fallbackOfRunId: finalized.id,
      fallbackReason: "provider_unavailable:quota_exhausted",
      fallbackProvider: "zhipu",
      fallbackModel: "glm-5.3-flash",
      fallbackAttempt: 1,
    });

    const fallbackFinalized = await waitForRunTerminal(heartbeat, fallbackRun!.id);
    expect(fallbackFinalized.status).toBe("succeeded");
    expect(capturedConfigs[0]).toMatchObject({ provider: "zhipu", model: "glm-5.3-flash" });

    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finalized.id));
    expect(events.some((event) => event.message.includes("queued fallback"))).toBe(true);
    expect(events.some((event) => event.message.includes("transient adapter failure"))).toBe(false);
    expect(events.some((event) => event.message.includes("transient server overload"))).toBe(false);

    // 게이트/서킷은 1차 키(anthropic/claude-primary-model)에 unavailable 홀드를 기록했다.
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY_GATE_KEY).unavailable).toBe(true);
    expect(globalProviderPacingTracker.getQuotaCircuit(PRIMARY_GATE_KEY)).not.toBeNull();
  });

  it("replays the live devin upgrade-to-pro error: typed entitlement code fails over exactly once", async () => {
    executeSpy
      .mockImplementationOnce(async () =>
        failedAdapterResult({ errorMessage: LIVE_ENTITLEMENT_ERROR, errorCode: "provider_entitlement_required" }),
      )
      .mockImplementationOnce(async ({ config }) => {
        capturedConfigs.push(structuredClone(config) as Record<string, unknown>);
        return successfulAdapterResult();
      });

    const { agentId, issueId } = await seedAgentWithIssue(db, fallbackAdapterConfig, "PO-ENTITLE-1");
    const heartbeat = heartbeatService(db);
    const finalized = await runOnce(heartbeat, agentId, issueId);

    expect(finalized.status).toBe("failed");
    expect(finalized.errorCode).toBe("provider_entitlement_required");

    const { children, match: fallbackRun } = await waitForChildRun(
      db,
      finalized.id,
      (run) => (run.contextSnapshot as Record<string, unknown>).wakeReason === "adapter_fallback",
    );
    expect(fallbackRun).toBeTruthy();
    expect(children).toHaveLength(1);
    expect((fallbackRun!.contextSnapshot as Record<string, unknown>).fallbackReason).toBe("provider_unavailable:entitlement");
    expect(await waitForRunTerminal(heartbeat, fallbackRun!.id)).toMatchObject({ status: "succeeded" });
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY_GATE_KEY)).toMatchObject({ unavailable: true, reason: "entitlement" });
  });

  it("keeps the durable overload backoff for a bare 429 without a reset (no fallback run)", async () => {
    executeSpy.mockImplementation(async () => failedAdapterResult({ errorMessage: "429 Too Many Requests", errorCode: "provider_rate_limited" }));

    const { agentId, issueId } = await seedAgentWithIssue(db, fallbackAdapterConfig, "PO-BARE429-1");
    const heartbeat = heartbeatService(db);
    const finalized = await runOnce(heartbeat, agentId, issueId);

    expect(finalized.status).toBe("failed");
    const { children, match: backoffRun } = await waitForChildRun(
      db,
      finalized.id,
      (run) => (run.contextSnapshot as Record<string, unknown>).providerBackoff !== undefined,
    );
    expect(backoffRun).toBeTruthy();
    expect(children.every((run) => (run.contextSnapshot as Record<string, unknown>).wakeReason !== "adapter_fallback")).toBe(true);
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY_GATE_KEY).unavailable).toBe(false);
  });

  it("does not queue a fallback when no healthy fallback candidate is configured", async () => {
    executeSpy.mockImplementation(async () => failedAdapterResult({ errorMessage: LIVE_QUOTA_ERROR }));

    const { agentId, issueId } = await seedAgentWithIssue(db, {
      command: "claude",
      provider: "anthropic",
      model: "claude-primary-model",
    }, "PO-NOFALLBACK-1");
    const heartbeat = heartbeatService(db);
    const finalized = await runOnce(heartbeat, agentId, issueId);

    expect(finalized.status).toBe("failed");
    // unavailable 이어도 healthy 후보가 없으면 같은-모델 재시도/백오프 우회를 하지 않는다:
    // 과부하 백오프 child 가 durable 로 남는다(오늘의 동작).
    const { match: backoffRun } = await waitForChildRun(
      db,
      finalized.id,
      (run) => (run.contextSnapshot as Record<string, unknown>).providerBackoff !== undefined,
    );
    expect(backoffRun).toBeTruthy();
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY_GATE_KEY).unavailable).toBe(true);
  });
});
