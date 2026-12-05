import { afterEach, describe, expect, it } from "vitest";
import {
  createProviderPacingTracker,
  PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV,
  resolveProviderMaxInflight,
  resolveProviderPacingTarget,
} from "../services/heartbeat-provider-pacing-tracker.js";

describe("resolveProviderMaxInflight", () => {
  it("returns null when unset or invalid and clamps valid positives to [1, 100]", () => {
    expect(resolveProviderMaxInflight(undefined)).toBeNull();
    expect(resolveProviderMaxInflight("")).toBeNull();
    expect(resolveProviderMaxInflight("0")).toBeNull();
    expect(resolveProviderMaxInflight("-4")).toBeNull();
    expect(resolveProviderMaxInflight("abc")).toBeNull();
    expect(resolveProviderMaxInflight("20")).toBe(20);
    expect(resolveProviderMaxInflight("250")).toBe(100);
  });
});

describe("resolveProviderPacingTarget", () => {
  it("normalizes (adapterType, provider, model) with fallback overrides", () => {
    const target = resolveProviderPacingTarget(
      {
        agentId: "agent-1",
        contextSnapshot: {
          fallbackAdapterType: " codex_local ",
          fallbackProvider: "openai",
          fallbackModel: "gpt-5",
        },
      },
      {
        adapterType: "claude_local",
        adapterConfig: { provider: "anthropic", model: "claude-sonnet" },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 12 } },
      } as Parameters<typeof resolveProviderPacingTarget>[1],
    );

    expect(target).toEqual({
      agentId: "agent-1",
      configuredSlots: 12,
      key: { adapterType: "codex_local", provider: "openai", model: "gpt-5" },
    });
  });
});

describe("createProviderPacingTracker", () => {
  const originalMaxInflight = process.env[PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV];
  const key = { adapterType: "claude_local", provider: "anthropic", model: "claude-opus" };

  afterEach(() => {
    if (originalMaxInflight === undefined) delete process.env[PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV];
    else process.env[PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV] = originalMaxInflight;
  });

  it("halves effective slots at 1-2 rate limits and clamps to 1 slot at >=3 within 2m window", () => {
    const tracker = createProviderPacingTracker();
    const t0 = 1_000_000;
    const target = { agentId: "agent-a", configuredSlots: 8, key };

    expect(tracker.evaluate(target, t0).effectiveSlots).toBe(8);

    tracker.recordAdapterFailure(key, { errorMessage: "HTTP 429 rate limit" }, t0);
    expect(tracker.evaluate(target, t0 + 1_000).effectiveSlots).toBe(4);

    tracker.recordAdapterFailure(key, { errorMessage: "HTTP 503 busy" }, t0 + 2_000);
    expect(tracker.evaluate(target, t0 + 3_000).effectiveSlots).toBe(4);

    tracker.recordAdapterFailure(key, { errorMessage: "HTTP 429 too many requests" }, t0 + 4_000);
    expect(tracker.evaluate(target, t0 + 5_000).effectiveSlots).toBe(1);

    // Sliding window expires after 2 minutes.
    expect(tracker.evaluate(target, t0 + 130_000).effectiveSlots).toBe(8);
  });

  it("never deadlocks bare 503 retries without retryAfterMs, while enforcing explicit retryAfterMs cooldown", () => {
    const tracker = createProviderPacingTracker();
    const t0 = 2_000_000;
    const target = { agentId: "agent-a", configuredSlots: 1, key };

    for (let i = 0; i < 6; i += 1) {
      tracker.recordAdapterFailure(key, { errorCode: "adapter_failed", errorMessage: "HTTP 503 busy" }, t0 + i * 10);
    }
    expect(tracker.evaluate(target, t0 + 100)).toMatchObject({
      canDispatchNow: true,
      effectiveSlots: 1,
      reason: "ok",
    });

    tracker.recordAdapterFailure(
      key,
      { errorMessage: "429 rate limit", errorMeta: { retryAfterMs: 120_000 } },
      t0 + 200,
    );
    expect(tracker.evaluate(target, t0 + 1_000)).toMatchObject({
      canDispatchNow: false,
      reason: "cooldown_active",
      retryAfterMs: 59_200,
    });
    expect(tracker.evaluate(target, t0 + 60_200).canDispatchNow).toBe(true);
  });

  it("prevents healthy multi-agent starvation and enforces optional PAPERWORK_PROVIDER_MAX_INFLIGHT", () => {
    delete process.env[PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV];
    const tracker = createProviderPacingTracker();
    const t0 = 3_000_000;

    for (let i = 0; i < 6; i += 1) {
      tracker.acquire(`run-a-${i}`, key, "agent-a");
    }
    const agentB = { agentId: "agent-b", configuredSlots: 5, key };
    expect(tracker.evaluate(agentB, t0)).toMatchObject({
      canDispatchNow: true,
      effectiveSlots: 5,
      reason: "ok",
    });

    process.env[PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV] = "6";
    expect(tracker.evaluate(agentB, t0)).toMatchObject({
      canDispatchNow: false,
      effectiveSlots: 6,
      reason: "at_slot_limit",
    });
  });

  it("keeps acquire and release idempotent by runId and ignores permanent auth errors", () => {
    const tracker = createProviderPacingTracker();
    tracker.acquire("run-1", key, "agent-a");
    tracker.acquire("run-1", key, "agent-a");
    expect(tracker.inFlightCount(key)).toBe(1);

    tracker.recordAdapterFailure(key, { errorCode: "claude_auth_required", errorMessage: "429 unauthorized" }, 1_000);
    expect(tracker.evaluate({ agentId: "agent-a", configuredSlots: 4, key }, 1_000).effectiveSlots).toBe(4);

    tracker.release("run-1");
    tracker.release("run-1");
    expect(tracker.inFlightCount(key)).toBe(0);
    tracker.clear();
    expect(tracker.inFlightCount()).toBe(0);
  });

  it("immediately allows successor claim after release when configuredSlots = 1", () => {
    const tracker = createProviderPacingTracker();
    const target = { agentId: "agent-a", configuredSlots: 1, key };
    tracker.acquire("run-1", target.key, target.agentId);
    expect(tracker.canClaimRun(target, 1_000)).toBe(false);
    tracker.release("run-1");
    expect(tracker.canClaimRun(target, 1_000)).toBe(true);
  });

  it("aligns recordAdapterFailure, recordSuccess, and canClaimRun on canonical resolveProviderPacingTarget key", () => {
    const tracker = createProviderPacingTracker();
    const agent = {
      adapterType: "claude_local",
      adapterConfig: { provider: "anthropic" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    } as Parameters<typeof resolveProviderPacingTarget>[1];
    const run1Target = resolveProviderPacingTarget({ agentId: "agent-a", contextSnapshot: {} }, agent);
    const run2Target = resolveProviderPacingTarget({ agentId: "agent-a", contextSnapshot: {} }, agent);

    tracker.recordAdapterFailure(
      run1Target.key,
      { errorMessage: "429 rate limit", errorMeta: { retryAfterMs: 15_000 } },
      5_000,
    );
    expect(tracker.canClaimRun(run2Target, 5_500)).toBe(false);
    tracker.recordSuccess(run1Target.key);
    expect(tracker.canClaimRun(run2Target, 5_500)).toBe(true);
  });
});
