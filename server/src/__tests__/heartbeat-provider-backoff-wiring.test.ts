import { describe, expect, it } from "vitest";
import {
  createProviderPacingTracker,
  PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV,
} from "../services/heartbeat-provider-pacing-tracker.js";
import { evaluateRunHarnessRoute, harnessRouteRequestSchema } from "../services/run-harness-policy.js";

const key = { adapterType: "claude_local", provider: "anthropic", model: "claude-opus" };
const target = { agentId: "agent-a", configuredSlots: 4, key };

describe("heartbeat-provider-backoff wiring (HARNESS-S1b)", () => {
  it("applies clamped network_transient cooldown 15s/30s/60s, trips the circuit at 3, and resets on success", () => {
    const tracker = createProviderPacingTracker();
    const t0 = 1_000_000;

    tracker.recordAdapterFailure(key, { errorMessage: "HTTP 502 bad gateway", exitCode: 1 }, t0);
    expect(tracker.getProviderBackoffState(key, t0 + 1)).toMatchObject({
      consecutiveFailures: 1,
      errorClass: "network_transient",
      backoffMs: 15_000,
      circuitOpen: false,
    });
    expect(tracker.evaluate(target, t0 + 1_000)).toMatchObject({
      canDispatchNow: false,
      reason: "cooldown_active",
      retryAfterMs: 14_000,
    });
    expect(tracker.evaluate(target, t0 + 15_001).canDispatchNow).toBe(true);
    expect(tracker.getProviderBackoffState(key, t0 + 120_001)).toBeNull();

    tracker.recordAdapterFailure(key, { errorMessage: "ECONNRESET socket hang up" }, t0 + 16_000);
    expect(tracker.getProviderBackoffState(key, t0 + 16_001)?.backoffMs).toBe(30_000);

    tracker.recordAdapterFailure(key, { errorMessage: "ETIMEDOUT fetch failed" }, t0 + 17_000);
    expect(tracker.getProviderBackoffState(key, t0 + 17_001)).toMatchObject({
      consecutiveFailures: 3,
      errorClass: "network_transient",
      backoffMs: 60_000,
      circuitOpen: true,
    });
    expect(tracker.evaluate(target, t0 + 18_000)).toMatchObject({
      canDispatchNow: false,
      reason: "cooldown_active",
      retryAfterMs: 59_000,
    });

    tracker.recordSuccess(key);
    expect(tracker.getProviderBackoffState(key, t0 + 19_000)).toBeNull();
    expect(tracker.evaluate(target, t0 + 19_000)).toMatchObject({ canDispatchNow: true, reason: "ok" });
  });

  it("auth_fatal trips the circuit on failure 1 without touching evaluate() slots (Trap 4B)", () => {
    const tracker = createProviderPacingTracker();
    tracker.recordAdapterFailure(key, { errorCode: "claude_auth_required", errorMessage: "429 unauthorized" }, 1_000);
    expect(tracker.getProviderBackoffState(key, 1_001)).toMatchObject({
      consecutiveFailures: 1,
      errorClass: "auth_fatal",
      backoffMs: 0,
      circuitOpen: true,
    });
    expect(tracker.evaluate(target, 1_001).effectiveSlots).toBe(4);
    expect(tracker.evaluate(target, 1_001).canDispatchNow).toBe(true);

    const bare = createProviderPacingTracker();
    bare.recordAdapterFailure(key, { errorCode: "provider_auth_required" }, 2_000);
    expect(bare.getProviderBackoffState(key, 2_001)).toMatchObject({ errorClass: "auth_fatal", circuitOpen: true });
    expect(bare.evaluate(target, 2_001).effectiveSlots).toBe(4);
  });

  it("keeps bare 503 dispatchable while recording circuit state (Trap 4A)", () => {
    const tracker = createProviderPacingTracker();
    const t0 = 2_000_000;
    for (let i = 0; i < 6; i += 1) {
      tracker.recordAdapterFailure(key, { errorCode: "adapter_failed", errorMessage: "HTTP 503 busy" }, t0 + i * 10);
    }
    expect(tracker.evaluate({ agentId: "agent-a", configuredSlots: 1, key }, t0 + 100)).toMatchObject({
      canDispatchNow: true,
      effectiveSlots: 1,
      reason: "ok",
    });
    expect(tracker.getProviderBackoffState(key, t0 + 100)).toMatchObject({
      errorClass: "overloaded",
      circuitOpen: true,
    });
  });

  it("keeps 3x bare 429 as provider_throttled, never a hard cooldown (Trap 4C)", () => {
    delete process.env[PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV];
    const tracker = createProviderPacingTracker();
    tracker.acquire("run-parent", key, "agent-1");
    for (let i = 0; i < 3; i += 1) {
      tracker.recordAdapterFailure(key, { errorCode: "provider_rate_limited", errorMessage: "429" }, 1_000 + i);
    }
    const decision = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({ taskSummary: "Split", subtaskCount: 2, estimatedMinutes: 10 }),
      outcomes: [],
      run: { agentId: "agent-1", contextSnapshot: {} },
      agent: {
        adapterType: "claude_local",
        adapterConfig: { provider: "anthropic", model: "claude-opus" },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      },
      activeHarnessSliceCountForAgent: 0,
      parentFanoutGroupCount: 0,
      pacingTracker: tracker,
      nowMs: 2_000,
    });
    expect(decision.route).toBe("degrade_to_sharp");
    expect(decision.degradedReason).toBe("provider_throttled");
    expect(tracker.getProviderBackoffState(key, 2_000)).toMatchObject({
      errorClass: "rate_limit",
      circuitOpen: true,
    });
  });

  it("clamps explicit retryAfterMs of 120s to the 60s cooldown ceiling (Trap 4D)", () => {
    const tracker = createProviderPacingTracker();
    const t0 = 3_000_000;
    tracker.recordAdapterFailure(key, { errorMessage: "429 rate limit", errorMeta: { retryAfterMs: 120_000 } }, t0);
    expect(tracker.evaluate(target, t0 + 1_000)).toMatchObject({
      canDispatchNow: false,
      reason: "cooldown_active",
      retryAfterMs: 59_000,
    });
    expect(tracker.evaluate(target, t0 + 60_001).canDispatchNow).toBe(true);
  });

  it("clear() resets every backoff snapshot and unknown errors never trip the circuit", () => {
    const tracker = createProviderPacingTracker();
    const otherKey = { adapterType: "codex_local", provider: "openai", model: "gpt-5" };

    tracker.recordAdapterFailure(key, { errorMessage: "HTTP 504 gateway timeout" }, 1_000);
    tracker.recordAdapterFailure(otherKey, { errorMessage: "panic: unrecoverable driver crash" }, 1_000);

    expect(tracker.getProviderBackoffState(key, 1_001)).toMatchObject({ errorClass: "network_transient" });
    expect(tracker.getProviderBackoffState(otherKey, 1_001)).toMatchObject({
      errorClass: "unknown",
      circuitOpen: false,
      backoffMs: 0,
    });

    tracker.clear();
    expect(tracker.getProviderBackoffState(key, 1_002)).toBeNull();
    expect(tracker.getProviderBackoffState(otherKey, 1_002)).toBeNull();
    expect(tracker.evaluate({ agentId: "agent-a", configuredSlots: 2, key }, 1_002).canDispatchNow).toBe(true);
  });
});
