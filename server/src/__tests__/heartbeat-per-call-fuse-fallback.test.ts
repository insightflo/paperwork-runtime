import { describe, expect, it } from "vitest";
import {
  CONSECUTIVE_NON_EXECUTABLE_FALLBACK_CODES,
  CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD,
  PER_CALL_TIME_FUSE_FALLBACK_THRESHOLD,
  adapterFallbackEligibility,
  isAdapterFallbackEligibleFailureClass,
  isConsecutiveNonExecutableFailureCode,
} from "../services/heartbeat-fallback-eligibility.js";
import {
  EXECUTION_TARGET_CONTEXT_KEY,
  buildHeartbeatExecutionTarget,
  countConsecutiveNonExecutableFailureRows,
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

  it("keeps legacy turn_budget_exceeded fuse-count field isolated and 9 permanently excluded classes ineligible", () => {
    expect(CONSECUTIVE_NON_EXECUTABLE_FALLBACK_THRESHOLD).toBe(2);
    expect([...CONSECUTIVE_NON_EXECUTABLE_FALLBACK_CODES]).toEqual([
      "turn_budget_exceeded",
      "per_call_time_fuse_exceeded",
      "adapter_failed",
      "output_length_exceeded",
    ]);
    expect(adapterFallbackEligibility("turn_budget_exceeded", { consecutivePerCallTimeFuseCount: 5 })).toEqual({
      eligible: false,
      reason: "ineligible_failure_class:turn_budget_exceeded",
    });
    expect(adapterFallbackEligibility("turn_budget_exceeded", { consecutiveNonExecutableFailureCount: 1 })).toEqual({
      eligible: false,
      reason: "ineligible_failure_class:turn_budget_exceeded",
    });
    const permanentlyExcluded = [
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
    for (const errorCode of permanentlyExcluded) {
      expect(adapterFallbackEligibility(errorCode, {
        consecutivePerCallTimeFuseCount: 5,
        consecutiveNonExecutableFailureCount: 5,
      })).toEqual({
        eligible: false,
        reason: `ineligible_failure_class:${errorCode}`,
      });
    }
  });

  it("promotes all 4 non-executable failure classes at consecutiveNonExecutableFailureCount >= 2", () => {
    const direct = [
      ["adapter_failed", "transient_retry_then_fallback"],
      ["output_length_exceeded", "fallback_directly"],
    ] as const;
    for (const [errorCode, recoveryOrder] of direct) {
      const expected = { eligible: true, failureClass: errorCode, recoveryOrder } as const;
      expect(adapterFallbackEligibility(errorCode)).toEqual(expected);
      expect(adapterFallbackEligibility(errorCode, { consecutiveNonExecutableFailureCount: 1 })).toEqual(expected);
      expect(isAdapterFallbackEligibleFailureClass(errorCode)).toBe(true);
    }
    const promoted = [
      ["turn_budget_exceeded", "consecutive_non_executable_fallback"],
      ["per_call_time_fuse_exceeded", "consecutive_fuse_fallback"],
      ["adapter_failed", "consecutive_non_executable_fallback"],
      ["output_length_exceeded", "consecutive_non_executable_fallback"],
    ] as const;
    for (const [errorCode, recoveryOrder] of promoted) {
      expect(adapterFallbackEligibility(errorCode, { consecutiveNonExecutableFailureCount: 2 })).toEqual({
        eligible: true,
        failureClass: errorCode,
        recoveryOrder,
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
      id: "run-snapshot",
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
      id: "run-key-snapshot",
      retryOfRunId: null,
      contextSnapshot: { [EXECUTION_TARGET_CONTEXT_KEY]: fromSnapshot },
      usageJson: null,
    }, "pi_local")).toBe(JSON.stringify(["pi_local", "openai", "gpt-5.4"]));

    // 2. Falls back to usageJson while ignoring "unknown"
    expect(resolvePersistedExecutionTargetKey({
      id: "run-usage",
      retryOfRunId: null,
      contextSnapshot: {},
      usageJson: { provider: "UNKNOWN", model: "gpt-5.4" },
    }, "pi_local")).toBe(JSON.stringify(["pi_local", null, "gpt-5.4"]));

    // 3. Falls back to valid adapter_fallback context only when retryOfRunId matches fallbackOfRunId
    expect(resolvePersistedExecutionTargetKey({
      id: "run-legacy",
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
      id: "run-stale",
      retryOfRunId: null,
      contextSnapshot: { fallbackModel: "stale-model" },
      usageJson: { model: "unknown" },
    }, "pi_local")).toBeNull();

    // 5. [PROVIDER-OUTAGE-FAILOVER S2a] substitution 형식(providerBlockSubstitution === run.id)도
    //    paperclipExecutionTarget/usageJson 없이 fallbackProvider/fallbackModel 오버레이를 상속한다.
    const substitutionRun = {
      id: "run-substitution",
      retryOfRunId: null,
      contextSnapshot: {
        providerBlockSubstitution: "run-substitution",
        fallbackReason: "provider_block_substitution",
        fallbackProvider: "zhipu",
        fallbackModel: "glm-a",
      },
      usageJson: null,
    };
    expect(resolvePersistedExecutionTarget(substitutionRun, "pi_local")).toEqual({
      adapterType: "pi_local", provider: "zhipu", model: "glm-a",
    });
    expect(resolvePersistedExecutionTargetKey(substitutionRun, "pi_local")).toBe(JSON.stringify(["pi_local", "zhipu", "glm-a"]));

    // 6. 스탬프가 다른 run 을 가리키면 폴백 상속 없이 실패 닫힘(provider/model → null, key → null).
    const mismatchedRun = {
      ...substitutionRun,
      contextSnapshot: { ...substitutionRun.contextSnapshot, providerBlockSubstitution: "other-run" },
    };
    expect(resolvePersistedExecutionTarget(mismatchedRun, "pi_local")).toEqual({
      adapterType: "pi_local", provider: null, model: null,
    });
    expect(resolvePersistedExecutionTargetKey(mismatchedRun, "pi_local")).toBeNull();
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

  it("counts 4x4 cross-code consecutive non-executable streaks and tracks allPerCallTimeFuse accurately", () => {
    const currentKey = JSON.stringify(["pi_local", "openai", "gpt-5.4"]);
    const codes = ["turn_budget_exceeded", "per_call_time_fuse_exceeded", "adapter_failed", "output_length_exceeded"] as const;
    const makeRow = (id: string, errorCode: string, model = "gpt-5.4", status: ConsecutiveFuseScanRow["status"] = "failed"): ConsecutiveFuseScanRow => ({
      id, status, errorCode, retryOfRunId: null,
      contextSnapshot: { [EXECUTION_TARGET_CONTEXT_KEY]: { adapterType: "pi_local", provider: "openai", model } },
      usageJson: null,
    });

    for (const first of codes) {
      expect(isConsecutiveNonExecutableFailureCode(first)).toBe(true);
      for (const second of codes) {
        const streak = countConsecutiveNonExecutableFailureRows({
          currentTargetKey: currentKey, currentErrorCode: second, defaultAdapterType: "pi_local",
          priorRows: [makeRow("r1", first)],
        });
        expect(streak).toEqual({
          count: 2,
          errorCodes: [second, first],
          allPerCallTimeFuse: first === "per_call_time_fuse_exceeded" && second === "per_call_time_fuse_exceeded",
        });
      }
    }

    expect(countConsecutiveNonExecutableFailureRows({
      currentTargetKey: currentKey, currentErrorCode: "turn_budget_exceeded", defaultAdapterType: "pi_local",
      priorRows: [makeRow("r2", "no_progress_loop"), makeRow("r1", "per_call_time_fuse_exceeded")],
    })).toEqual({ count: 1, errorCodes: ["turn_budget_exceeded"], allPerCallTimeFuse: false });

    expect(countConsecutiveNonExecutableFailureRows({
      currentTargetKey: currentKey, currentErrorCode: "adapter_failed", defaultAdapterType: "pi_local",
      priorRows: [makeRow("r2", "turn_budget_exceeded", "claude-sonnet"), makeRow("r1", "adapter_failed")],
    })).toEqual({ count: 1, errorCodes: ["adapter_failed"], allPerCallTimeFuse: false });
  });
});
