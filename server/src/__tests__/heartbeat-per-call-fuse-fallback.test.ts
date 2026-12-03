import { describe, expect, it } from "vitest";
import {
  PER_CALL_TIME_FUSE_FALLBACK_THRESHOLD,
  adapterFallbackEligibility,
  isAdapterFallbackEligibleFailureClass,
} from "../services/heartbeat-fallback-eligibility.js";
import {
  EXECUTION_TARGET_CONTEXT_KEY,
  buildHeartbeatExecutionTarget,
  countConsecutivePerCallTimeFuseRows,
  normalizeKnownTargetValue,
  resolvePersistedExecutionTarget,
  resolvePersistedExecutionTargetKey,
  type ConsecutiveFuseScanRow,
} from "../services/heartbeat-failure-fallback.js";

describe("heartbeat per_call_time_fuse_exceeded fallback eligibility", () => {
  it("keeps 1-arg and <2 consecutive fuse counts ineligible", () => {
    expect(PER_CALL_TIME_FUSE_FALLBACK_THRESHOLD).toBe(2);
    expect(isAdapterFallbackEligibleFailureClass("per_call_time_fuse_exceeded")).toBe(false);
    for (const ctx of [undefined, {}, { consecutivePerCallTimeFuseCount: 0 }, { consecutivePerCallTimeFuseCount: 1 }, { consecutivePerCallTimeFuseCount: Number.NaN }, { consecutivePerCallTimeFuseCount: Number.POSITIVE_INFINITY }]) {
      expect(adapterFallbackEligibility("per_call_time_fuse_exceeded", ctx)).toEqual({
        eligible: false,
        reason: "ineligible_failure_class:per_call_time_fuse_exceeded",
      });
    }
  });

  it("promotes per_call_time_fuse_exceeded when consecutive count reaches threshold", () => {
    for (const count of [2, 3, 8]) {
      expect(adapterFallbackEligibility("per_call_time_fuse_exceeded", { consecutivePerCallTimeFuseCount: count })).toEqual({
        eligible: true,
        failureClass: "per_call_time_fuse_exceeded",
        recoveryOrder: "consecutive_fuse_fallback",
      });
    }
  });

  it("keeps turn_budget_exceeded and all other ineligible classes unconditionally ineligible", () => {
    const excluded = [
      "turn_budget_exceeded",
      "turn_budget_continuation_would_rotate",
      "turn_budget_continuation_checkpoint_invalid",
      "cancelled",
      "budget_exceeded",
      "no_progress_loop",
      "qa_artifact_verdict_failed",
      "manifest_broad_scan_blocked",
      "stale_queued",
      "issue_done_child_not_exited",
    ] as const;
    for (const errorCode of excluded) {
      expect(adapterFallbackEligibility(errorCode, { consecutivePerCallTimeFuseCount: 5 })).toEqual({
        eligible: false,
        reason: `ineligible_failure_class:${errorCode}`,
      });
    }
  });
});

describe("execution target resolution and consecutive fuse row walk", () => {
  it("normalizes known values and resolves snapshot target -> usageJson -> valid fallback context", () => {
    expect(normalizeKnownTargetValue("  ")).toBeNull();
    expect(normalizeKnownTargetValue("Unknown")).toBeNull();
    expect(normalizeKnownTargetValue(" gpt-5.4 ")).toBe("gpt-5.4");

    expect(buildHeartbeatExecutionTarget({
      adapterType: "pi_local",
      adapterProvider: "unknown",
      adapterModel: "  ",
      runtimeConfig: { provider: "openai", model: "gpt-5.4" },
      context: { fallbackProvider: "anthropic", fallbackModel: "claude-sonnet" },
    })).toEqual({ adapterType: "pi_local", provider: "openai", model: "gpt-5.4" });

    // 1. Prefers contextSnapshot.paperclipExecutionTarget over usageJson and fallback context
    const fromSnapshot = resolvePersistedExecutionTarget({
      retryOfRunId: "parent-1",
      contextSnapshot: {
        wakeReason: "adapter_fallback",
        fallbackOfRunId: "parent-1",
        fallbackAdapterType: "codex_local",
        fallbackProvider: "anthropic",
        fallbackModel: "claude-fallback",
        [EXECUTION_TARGET_CONTEXT_KEY]: { adapterType: "pi_local", provider: "OpenAI", model: "GPT-5.4" },
      },
      usageJson: { provider: "deepseek", model: "deepseek-chat" },
    }, "pi_local");
    expect(fromSnapshot).toEqual({ adapterType: "pi_local", provider: "OpenAI", model: "GPT-5.4" });
    expect(resolvePersistedExecutionTargetKey({
      retryOfRunId: null,
      contextSnapshot: { [EXECUTION_TARGET_CONTEXT_KEY]: fromSnapshot },
      usageJson: null,
    }, "pi_local")).toBe(JSON.stringify(["pi_local", "openai", "gpt-5.4"]));

    // 2. Falls back to usageJson while ignoring "unknown"
    expect(resolvePersistedExecutionTargetKey({
      retryOfRunId: null,
      contextSnapshot: {},
      usageJson: { provider: "UNKNOWN", model: "gpt-5.4" },
    }, "pi_local")).toBe(JSON.stringify(["pi_local", null, "gpt-5.4"]));

    // 3. Falls back to valid adapter_fallback context only when retryOfRunId matches fallbackOfRunId
    expect(resolvePersistedExecutionTargetKey({
      retryOfRunId: "parent-1",
      contextSnapshot: {
        wakeReason: "adapter_fallback",
        fallbackOfRunId: "parent-1",
        fallbackAdapterType: "codex_local",
        fallbackProvider: "anthropic",
        fallbackModel: "claude-sonnet",
      },
      usageJson: { provider: "unknown", model: "unknown" },
    }, "pi_local")).toBe(JSON.stringify(["codex_local", "anthropic", "claude-sonnet"]));

    // 4. Fails closed when model is missing, "unknown", or only present on non-fallback context
    expect(resolvePersistedExecutionTargetKey({
      retryOfRunId: null,
      contextSnapshot: { fallbackModel: "stale-model" },
      usageJson: { model: "unknown" },
    }, "pi_local")).toBeNull();
  });

  it("counts strictly consecutive matching fuse rows and breaks on any mismatch", () => {
    const currentKey = JSON.stringify(["pi_local", "openai", "gpt-5.4"]);
    const fuseRow = (id: string, model: string | null, overrides: Partial<ConsecutiveFuseScanRow> = {}): ConsecutiveFuseScanRow => ({
      id,
      status: "failed",
      errorCode: "per_call_time_fuse_exceeded",
      retryOfRunId: null,
      contextSnapshot: model ? { [EXECUTION_TARGET_CONTEXT_KEY]: { adapterType: "pi_local", provider: "openai", model } } : {},
      usageJson: null,
      ...overrides,
    });

    expect(countConsecutivePerCallTimeFuseRows({
      currentTargetKey: currentKey, defaultAdapterType: "pi_local",
      priorRows: [fuseRow("r2", "gpt-5.4"), fuseRow("r1", "gpt-5.4")],
    })).toBe(3);

    expect(countConsecutivePerCallTimeFuseRows({
      currentTargetKey: currentKey, defaultAdapterType: "pi_local",
      priorRows: [fuseRow("r3", "gpt-5.4", { status: "succeeded", errorCode: null }), fuseRow("r2", "gpt-5.4")],
    })).toBe(1);

    expect(countConsecutivePerCallTimeFuseRows({
      currentTargetKey: currentKey, defaultAdapterType: "pi_local",
      priorRows: [fuseRow("r3", "claude-sonnet"), fuseRow("r2", "gpt-5.4")],
    })).toBe(1);

    expect(countConsecutivePerCallTimeFuseRows({
      currentTargetKey: currentKey, defaultAdapterType: "pi_local",
      priorRows: [fuseRow("r3", null), fuseRow("r2", "gpt-5.4")],
    })).toBe(1);
  });
});
