// [PROVIDER-OUTAGE-FAILOVER S1b] unavailable 실패의 폴백 자격과 1회 폴백 큐잉을 검증한다.
// - 매핑된 typed 코드들(quota/entitlement/auth)은 폴백 자격을 가진다.
// - budget_exceeded/cancelled/no_progress_loop/QA 등 기존 금지 클래스는 unavailable reason 이
//   있어도 절대 폴밄되지 않는다(기존 규칙이 우선한다).
// - maybeEnqueueFailureAdapterFallback 는 unavailable 실패에서 정확히 하나의 폴백 run 을 큐잉한다.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { agents, Db, heartbeatRuns } from "@paperwork/db";
import { maybeEnqueueFailureAdapterFallback } from "../services/heartbeat-failure-fallback.js";
import { adapterFallbackEligibility } from "../services/heartbeat-fallback-eligibility.js";
import { resolveProviderUnavailableFromFailure } from "../services/provider-unavailable.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";

// enqueueAdapterFallbackRun 의 DB/트랜잭션 의존만 가짜로 대체한다 — 컨텍스트 스냅샷 구성이 검증 대상이다.
const enqueueMocks = vi.hoisted(() => {
  const captured: { insertedRunValues?: Record<string, unknown> } = {};
  const childRunRow = () => ({
    id: "child-run-1", companyId: "company-1", agentId: "agent-1", issueId: null, status: "queued",
    contextSnapshot: captured.insertedRunValues?.contextSnapshot ?? {},
  });
  const fakeTx = {
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          captured.insertedRunValues = values;
          return [childRunRow()];
        },
      }),
    }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    select: () => ({ from: () => ({ where: async () => [childRunRow()] }) }),
  };
  return { captured, fakeTx };
});

vi.mock("@paperwork/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withTxTimeout: async (_db: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(enqueueMocks.fakeTx),
}));
vi.mock("../services/heartbeat-retry-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/heartbeat-retry-context.js")>()),
  retryContext: async () => ({ missionId: null, workflowRunId: null, stepId: null }),
}));
vi.mock("../services/heartbeat-finalization/producer-identity.js", () => ({
  retryWorkflowIdentity: async () => ({}),
}));
vi.mock("../services/heartbeat-workflow-wake.js", () => ({
  insertWorkflowWakeRequest: async () => [{ id: "wake-1" }],
}));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/effect-envelope.js", () => ({ resolveNextDispatchGeneration: async () => 7 }));
vi.mock("../services/heartbeat-finalization/authority-transfer.js", () => ({
  maybeTransferHeartbeatAuthorityToChild: async () => undefined,
}));

const QUOTA_TEXT = `429 <http 429> Weekly/Monthly Limit Exhausted. Your limit will reset at ${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19).replace("T", " ")}`;

const failedRunRow = (overrides: Record<string, unknown> = {}) => ({
  id: "run-quota-1",
  companyId: "company-1",
  agentId: "agent-1",
  issueId: null,
  status: "failed",
  errorCode: "adapter_failed",
  error: QUOTA_TEXT,
  contextSnapshot: {},
  processLossRetryCount: 0,
  retryOfRunId: null,
  ...overrides,
}) as unknown as typeof heartbeatRuns.$inferSelect;

const agentRow = (adapterConfig: Record<string, unknown> = {}) => ({
  id: "agent-1",
  companyId: "company-1",
  name: "Devin worker",
  adapterType: "devin_local",
  adapterConfig,
}) as unknown as typeof agents.$inferSelect;

const enqueueDeps = {
  db: {} as Db,
  resolveSessionBeforeForWakeup: async () => null,
  appendRunEvent: async () => ({}),
};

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
      enqueueMocks.captured.insertedRunValues = undefined;
      const runEvents: Array<Record<string, unknown>> = [];
      const queued = await maybeEnqueueFailureAdapterFallback({
        deps: { ...enqueueDeps, appendRunEvent: async (_run, _seq, event) => { runEvents.push(event.payload ?? {}); } },
        finalizedRun: failedRunRow({ errorCode: code, error: "auth refused" }),
        agent: agentRow({ command: "devin", fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] } }),
        failedErrorCode: code,
        exitCode: 1,
        errorMessage: "auth refused",
        transientRetryQueued: false,
        overload: false,
        turnBudgetContinuationQueued: false,
        turnBudgetSuppressFallback: false,
        devinLocalRoutingRecovery: null,
        nextSeq: () => 1,
        providerUnavailableFailure: { reason: "auth", resetsAtMs: null },
      });
      expect(queued?.id, code).toBe("child-run-1");
      const snapshot = enqueueMocks.captured.insertedRunValues?.contextSnapshot as Record<string, unknown>;
      expect(snapshot.fallbackReason, code).toBe("provider_unavailable:auth");
      expect(snapshot.fallbackOfRunId).toBe("run-quota-1");
      expect(snapshot.fallbackAttempt).toBe(1);
      // 정확히 하나의 폴백 run: 큐잉 직후 후계 run 을 다시 만들지 않는다(자격/시도 상한이 지켜진다).
      expect(runEvents.filter((payload) => typeof payload.fallbackRunId === "string")).toHaveLength(1);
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
    enqueueMocks.captured.insertedRunValues = undefined;
    const queued = await maybeEnqueueFailureAdapterFallback({
      deps: enqueueDeps,
      finalizedRun: failedRunRow({ error: QUOTA_TEXT }),
      agent: agentRow({
        command: "devin",
        provider: "devin",
        model: "swe-2-flash-medium",
        fallback: { order: [{ provider: "devin", model: "swe-2-flash-medium" }, { provider: "zhipu", model: "glm-5.3-flash" }] },
      }),
      failedErrorCode: "adapter_failed",
      exitCode: 1,
      errorMessage: QUOTA_TEXT,
      transientRetryQueued: false,
      overload: false,
      turnBudgetContinuationQueued: false,
      turnBudgetSuppressFallback: false,
      devinLocalRoutingRecovery: null,
      nextSeq: () => 1,
      providerUnavailableFailure: unavailable,
    });
    expect(queued?.id).toBe("child-run-1");
    const snapshot = enqueueMocks.captured.insertedRunValues?.contextSnapshot as Record<string, unknown>;
    expect(snapshot).toMatchObject({
      wakeReason: "adapter_fallback",
      fallbackReason: "provider_unavailable:quota_exhausted",
      fallbackProvider: "zhipu",
      fallbackModel: "glm-5.3-flash",
      fallbackCandidateIndex: 1,
    });
  });

  it("still queues a fallback for the devin entitlement code", async () => {
    const queued = await maybeEnqueueFailureAdapterFallback({
      deps: enqueueDeps,
      finalizedRun: failedRunRow({
        errorCode: "provider_entitlement_required",
        error: "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)",
      }),
      agent: agentRow({ command: "devin", fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] } }),
      failedErrorCode: "provider_entitlement_required",
      exitCode: 1,
      errorMessage: "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)",
      transientRetryQueued: false,
      overload: false,
      turnBudgetContinuationQueued: false,
      turnBudgetSuppressFallback: false,
      devinLocalRoutingRecovery: null,
      nextSeq: () => 1,
      providerUnavailableFailure: { reason: "entitlement", resetsAtMs: null },
    });
    expect(queued?.id).toBe("child-run-1");
    const snapshot = enqueueMocks.captured.insertedRunValues?.contextSnapshot as Record<string, unknown>;
    expect(snapshot.fallbackReason).toBe("provider_unavailable:entitlement");
  });

  it("does not queue a fallback when every configured candidate is blocked", async () => {
    const unavailable = resolveProviderUnavailableFromFailure({
      errorCode: "provider_entitlement_required",
      errorMessage: "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)",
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
    const queued = await maybeEnqueueFailureAdapterFallback({
      deps: enqueueDeps,
      finalizedRun: failedRunRow({
        errorCode: "provider_entitlement_required",
        error: "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)",
      }),
      agent: agentRow({
        command: "devin",
        provider: "devin",
        model: "swe-2-flash-medium",
        fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] },
      }),
      failedErrorCode: "provider_entitlement_required",
      exitCode: 1,
      errorMessage: "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)",
      transientRetryQueued: false,
      overload: false,
      turnBudgetContinuationQueued: false,
      turnBudgetSuppressFallback: false,
      devinLocalRoutingRecovery: null,
      nextSeq: () => 1,
      providerUnavailableFailure: unavailable,
    });
    expect(queued).toBeNull();
  });
});
