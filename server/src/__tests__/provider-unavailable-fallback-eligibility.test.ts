// [PROVIDER-OUTAGE-FAILOVER S1b] unavailable 실패의 폴백 자격과 1회 폴백 큐잉을 검증한다.
// - 매핑된 typed 코드들(quota/entitlement/auth)은 폴백 자격을 가진다.
// - budget_exceeded/cancelled/no_progress_loop/QA 등 기존 금지 클래스는 unavailable reason 이
//   있어도 절대 폴밄되지 않는다(기존 규칙이 우선한다).
// - maybeEnqueueFailureAdapterFallback 는 unavailable 실패에서 정확히 하나의 폴백 run 을 큐잉한다.
// [CI conformity] @paperwork/db mock(fakeTx) 를 제거하고 임베디드 PostgreSQL(real migrations) 로
//   실행한다 — enqueue 트랜잭션(wakeup insert → 부모 신원 검증 → run insert → wakeup 간id)이 진짜 DB
//   위에서 돈다. deps(resolveSessionBeforeForWakeup/appendRunEvent) 는 enqueue 함수의 공식 DI 표면이다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, type Db } from "@paperwork/db";
import { maybeEnqueueFailureAdapterFallback } from "../services/heartbeat-failure-fallback.js";
import { adapterFallbackEligibility } from "../services/heartbeat-fallback-eligibility.js";
import { resolveProviderUnavailableFromFailure } from "../services/provider-unavailable.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";

// [provider-reset-timezone stage 1] 같은 UTC instant 에 명시적 Z 를 초 뒤에 붙인다(assertion 불변).
const QUOTA_TEXT = `429 <http 429> Weekly/Monthly Limit Exhausted. Your limit will reset at ${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19).replace("T", " ")}Z`;
const ENTITLEMENT_TEXT = "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)";

type AgentRow = typeof agents.$inferSelect;
type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type ProviderUnavailableFailure = { reason: string; resetsAtMs: number | null };

const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

let db!: Db;
let instance: EmbeddedPostgresInstance | null = null;
let dataDir = "";

beforeAll(async () => {
  const started = await startTempDatabase();
  db = createDb(started.connectionString);
  instance = started.instance;
  dataDir = started.dataDir;
  process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
  process.env.PAPERCLIP_INSTANCE_ID = "s1b-eligibility-test";
}, 60_000);

afterAll(async () => {
  process.env.PAPERCLIP_HOME = originalPaperclipHome;
  process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;
  await instance?.stop();
  if (dataDir) await fs.promises.rm(dataDir, { recursive: true, force: true });
});

/** 시나리오별 고립: 회사 + active 에이전트를 실제로 시드한다(wake insert 의 agent FOR SHARE 검증 포함). */
async function seedWorld(adapterConfig: Record<string, unknown>): Promise<AgentRow> {
  const companyId = randomUUID();
  const agentId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "S1b eligibility co",
    issuePrefix: `S1B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Eligibility runner", role: "engineer", status: "active",
    adapterType: "devin_local", adapterConfig, runtimeConfig: {}, permissions: {},
  });
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  return agent;
}

/** finalized run 을 실제 행으로 시드하고 DB 가 반환한 행을 그대로 쓴다(부모 신원 검증이 실제로 통과). */
async function seedFailedRun(agent: AgentRow, errorCode: string, error: string): Promise<HeartbeatRunRow> {
  const runId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: runId, companyId: agent.companyId, agentId: agent.id, issueId: null,
    invocationSource: "automation", triggerDetail: "system", status: "failed",
    errorCode, error, contextSnapshot: {}, createdAt: new Date(), updatedAt: new Date(),
  });
  const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  return run;
}

async function callMaybeEnqueue(input: {
  agent: AgentRow; finalizedRun: HeartbeatRunRow; failedErrorCode: string; errorMessage: string;
  providerUnavailableFailure: ProviderUnavailableFailure | null;
}): Promise<{ queued: HeartbeatRunRow | null; runEvents: Array<Record<string, unknown>> }> {
  const runEvents: Array<Record<string, unknown>> = [];
  const queued = await maybeEnqueueFailureAdapterFallback({
    deps: {
      db,
      resolveSessionBeforeForWakeup: async () => null,
      appendRunEvent: async (_run, _seq, event) => { runEvents.push(event.payload ?? {}); },
    },
    finalizedRun: input.finalizedRun,
    agent: input.agent,
    failedErrorCode: input.failedErrorCode,
    exitCode: 1,
    errorMessage: input.errorMessage,
    transientRetryQueued: false,
    overload: false,
    turnBudgetContinuationQueued: false,
    turnBudgetSuppressFallback: false,
    devinLocalRoutingRecovery: null,
    nextSeq: () => 1,
    providerUnavailableFailure: input.providerUnavailableFailure,
  });
  return { queued, runEvents };
}

async function childRuns(parentRunId: string): Promise<HeartbeatRunRow[]> {
  return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, parentRunId));
}

describe("provider-unavailable fallback eligibility", () => {
  it("makes the mapped typed codes fallback-eligible without a streak", () => {
    for (const code of [
      "provider_quota_exhausted",
      "provider_entitlement_required",
      "provider_auth_required",
      "codex_auth_required",
      "auth_failed",
      "unauthorized",
    ]) {
      const eligibility = adapterFallbackEligibility(code);
      expect(eligibility, code).toMatchObject({ eligible: true, recoveryOrder: "provider_unavailable_fallback_directly" });
    }
  });

  it("promotes an unavailable reason for untyped rate-limit codes while deliberate ineligibility stays authoritative", () => {
    expect(adapterFallbackEligibility("provider_rate_limited", { providerUnavailableReason: "quota_exhausted" })).toMatchObject({
      eligible: true,
      failureClass: "provider_unavailable",
      recoveryOrder: "provider_unavailable_fallback_directly",
    });
    expect(adapterFallbackEligibility("adapter_failed", { providerUnavailableReason: "quota_exhausted" })).toMatchObject({
      eligible: true,
      failureClass: "provider_unavailable",
    });
    for (const code of ["budget_exceeded", "cancelled", "no_progress_loop", "qa_artifact_verdict_failed", "per_call_time_fuse_exceeded"]) {
      const eligibility = adapterFallbackEligibility(code, { providerUnavailableReason: "quota_exhausted" });
      expect(eligibility.eligible, code).toBe(false);
    }
  });

  it("each mapped auth code resolves to the auth reason and fails over exactly once", async () => {
    for (const code of ["codex_auth_required", "auth_failed", "provider_auth_required", "unauthorized"]) {
      expect(resolveProviderUnavailableFromFailure({ errorCode: code, errorMessage: "auth refused" })).toEqual({
        reason: "auth",
        resetsAtMs: null,
      });
      const agent = await seedWorld({ command: "devin", fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] } });
      const failedRun = await seedFailedRun(agent, code, "auth refused");
      const { queued, runEvents } = await callMaybeEnqueue({
        agent, finalizedRun: failedRun, failedErrorCode: code, errorMessage: "auth refused",
        providerUnavailableFailure: { reason: "auth", resetsAtMs: null },
      });
      // 정확히 하나의 폴백 run: 큐잉 직후 후계 run 을 다시 만들지 않는다(자격/시도 상한이 지켜진다).
      expect(queued, code).toBeTruthy();
      expect(queued!.retryOfRunId, code).toBe(failedRun.id);
      const children = await childRuns(failedRun.id);
      expect(children, code).toHaveLength(1);
      expect(runEvents.filter((payload) => typeof payload.fallbackRunId === "string"), code).toHaveLength(1);
      const snapshot = queued!.contextSnapshot as Record<string, unknown>;
      expect(snapshot.fallbackReason, code).toBe("provider_unavailable:auth");
      expect(snapshot.fallbackOfRunId, code).toBe(failedRun.id);
      expect(snapshot.fallbackAttempt, code).toBe(1);
    }
  });
});

describe("maybeEnqueueFailureAdapterFallback with provider-unavailable failures", () => {
  beforeEach(() => globalUsageLimitGate.clear());

  it("queues exactly one fallback run for the verbatim weekly-limit quota failure", async () => {
    const unavailable = resolveProviderUnavailableFromFailure({
      errorCode: "adapter_failed",
      errorMessage: QUOTA_TEXT,
      nowMs: Date.now(),
    });
    expect(unavailable).toMatchObject({ reason: "quota_exhausted" });
    // [재현 순서] heartbeat 게이트 블록이 먼저 unavailable 홀드를 기록한 뒤 폴백 후보를 고른다.
    globalUsageLimitGate.recordProviderUnavailable(
      { adapterType: "devin_local", provider: "devin", model: "swe-2-flash-medium" },
      { reason: "quota_exhausted", resetsAtMs: unavailable?.resetsAtMs ?? null },
    );
    const agent = await seedWorld({
      command: "devin",
      provider: "devin",
      model: "swe-2-flash-medium",
      fallback: { order: [{ provider: "devin", model: "swe-2-flash-medium" }, { provider: "zhipu", model: "glm-5.3-flash" }] },
    });
    const failedRun = await seedFailedRun(agent, "adapter_failed", QUOTA_TEXT);
    const { queued } = await callMaybeEnqueue({
      agent, finalizedRun: failedRun, failedErrorCode: "adapter_failed", errorMessage: QUOTA_TEXT,
      providerUnavailableFailure: unavailable ?? null,
    });
    expect(queued).toBeTruthy();
    expect(await childRuns(failedRun.id)).toHaveLength(1);
    // 실제 트랜잭션: wakeup 요청이 만들어지고 폴백 run 에 간다.
    expect(queued!.wakeupRequestId).toBeTruthy();
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, queued!.wakeupRequestId!));
    expect(wake?.runId).toBe(queued!.id);
    expect(queued!.contextSnapshot).toMatchObject({
      wakeReason: "adapter_fallback",
      fallbackReason: "provider_unavailable:quota_exhausted",
      fallbackProvider: "zhipu",
      fallbackModel: "glm-5.3-flash",
      fallbackCandidateIndex: 1,
    });
  });

  it("still queues a fallback for the devin entitlement code", async () => {
    const agent = await seedWorld({ command: "devin", fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] } });
    const failedRun = await seedFailedRun(agent, "provider_entitlement_required", ENTITLEMENT_TEXT);
    const { queued } = await callMaybeEnqueue({
      agent, finalizedRun: failedRun, failedErrorCode: "provider_entitlement_required", errorMessage: ENTITLEMENT_TEXT,
      providerUnavailableFailure: { reason: "entitlement", resetsAtMs: null },
    });
    expect(queued).toBeTruthy();
    expect(await childRuns(failedRun.id)).toHaveLength(1);
    expect((queued!.contextSnapshot as Record<string, unknown>).fallbackReason).toBe("provider_unavailable:entitlement");
  });

  it("does not queue a fallback when every configured candidate is blocked", async () => {
    const unavailable = resolveProviderUnavailableFromFailure({
      errorCode: "provider_entitlement_required",
      errorMessage: ENTITLEMENT_TEXT,
      nowMs: Date.now(),
    });
    globalUsageLimitGate.recordProviderUnavailable(
      { adapterType: "devin_local", provider: "devin", model: "swe-2-flash-medium" },
      { reason: "entitlement", nowMs: Date.now() },
    );
    globalUsageLimitGate.recordProviderUnavailable(
      { adapterType: "devin_local", provider: "zhipu", model: "glm-5.3-flash" },
      { reason: "entitlement", nowMs: Date.now() },
    );
    const agent = await seedWorld({
      command: "devin",
      provider: "devin",
      model: "swe-2-flash-medium",
      fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] },
    });
    const failedRun = await seedFailedRun(agent, "provider_entitlement_required", ENTITLEMENT_TEXT);
    const { queued } = await callMaybeEnqueue({
      agent, finalizedRun: failedRun, failedErrorCode: "provider_entitlement_required", errorMessage: ENTITLEMENT_TEXT,
      providerUnavailableFailure: unavailable ?? null,
    });
    expect(queued).toBeNull();
    expect(await childRuns(failedRun.id)).toHaveLength(0);
  });
});
