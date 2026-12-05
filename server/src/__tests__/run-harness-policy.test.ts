import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import {
  computeEwmaBetaPosterior,
  evaluateRunHarnessRoute,
  GAMMA,
  harnessRouteRequestSchema,
  isRunHarnessEnabled,
  LARGE_TASK_SPLIT_MINUTES,
  M0,
  N_MIN,
  SHARP_THRESHOLD,
  validateDisjointWriteTargets,
  VERIFIER_REJECT_WEIGHT,
} from "../services/run-harness-policy.js";

const baseAgent = {
  adapterType: "pi_local",
  adapterConfig: { provider: "anthropic", model: "claude-sonnet-4-6" },
  runtimeConfig: { heartbeat: { maxConcurrentRuns: 4 } },
};

const baseRun = {
  agentId: "agent-1",
  contextSnapshot: {},
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("run-harness-policy", () => {
  it("parses env enable flag conservatively", () => {
    expect(isRunHarnessEnabled({})).toBe(true);
    expect(isRunHarnessEnabled({ PAPERWORK_RUN_HARNESS_ENABLED: "1" })).toBe(true);
    expect(isRunHarnessEnabled({ PAPERWORK_RUN_HARNESS_ENABLED: "0" })).toBe(false);
    expect(isRunHarnessEnabled({ PAPERWORK_RUN_HARNESS_ENABLED: "false" })).toBe(false);
  });

  it("computes decayed Beta EWMA with neutral prior and verifier-reject 2x weight while isolating non-task failures", () => {
    const empty = computeEwmaBetaPosterior([]);
    expect(empty.effectiveN).toBe(0);
    expect(empty.posteriorP).toBeCloseTo(0.5, 6);
    expect(M0).toBe(6);

    const withIsolated = computeEwmaBetaPosterior([
      { success: true },
      { success: false, isolated: true },
      { success: false, verifierRejected: true },
    ]);
    const expectedAlpha = GAMMA * 1.0 + 0;
    const expectedBeta = GAMMA * 0 + VERIFIER_REJECT_WEIGHT;
    const expectedN = GAMMA * 1 + 1;
    expect(withIsolated.isolatedCount).toBe(1);
    expect(withIsolated.alpha).toBeCloseTo(expectedAlpha, 6);
    expect(withIsolated.beta).toBeCloseTo(expectedBeta, 6);
    expect(withIsolated.effectiveN).toBeCloseTo(expectedN, 6);
    expect(withIsolated.posteriorP).toBeCloseTo(
      (expectedAlpha + M0 / 2) / (expectedAlpha + expectedBeta + M0),
      6,
    );
  });

  it("routes single-unit and cold-start medium multi-target to sharp, and large >=8m cold-start to split", () => {
    const tracker = createProviderPacingTracker();
    const single = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({ taskSummary: "Fix typo", subtaskCount: 1 }),
      outcomes: [], run: baseRun, agent: baseAgent, activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: tracker, decisionId: "dec-1",
    });
    expect(single).toMatchObject({ route: "sharp", reason: "single_unit_task" });

    const multiReq = { taskSummary: "Implement 3 modules", subtaskCount: 3, independentTargets: ["a.ts", "b.ts", "c.ts"] };
    for (const extra of [{}, { estimatedMinutes: 4 }]) {
      const coldSharp = evaluateRunHarnessRoute({
        request: harnessRouteRequestSchema.parse({ ...multiReq, ...extra }),
        outcomes: [{ success: true }, { success: true }], run: baseRun, agent: baseAgent,
        activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: tracker, decisionId: "dec-2",
      });
      expect(coldSharp.route).toBe("sharp");
      expect(coldSharp.reason).toBe("cold_start_sharp_default");
      expect(coldSharp.metrics.effectiveN).toBeLessThan(N_MIN);
    }

    const coldLarge = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({ ...multiReq, estimatedMinutes: LARGE_TASK_SPLIT_MINUTES }),
      outcomes: [{ success: true }, { success: true }], run: baseRun, agent: baseAgent,
      activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: tracker, decisionId: "dec-3",
    });
    expect(coldLarge).toMatchObject({ route: "split", reason: "large_task_multi_target_split", recommendedConcurrency: 3 });
  });

  it("handles confident EWMA, low EWMA, large-task override, and cold-start forced_split", () => {
    const tracker = createProviderPacingTracker();
    const strongHistory = Array.from({ length: 12 }, () => ({ success: true }));
    const confident = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({
        taskSummary: "Update 3 files", subtaskCount: 3, independentTargets: ["a.ts", "b.ts", "c.ts"], consecutiveErrors: 0, estimatedMinutes: 4,
      }),
      outcomes: strongHistory, run: baseRun, agent: baseAgent, activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: tracker,
    });
    expect(confident.metrics.effectiveN).toBeGreaterThanOrEqual(N_MIN);
    expect(confident.metrics.posteriorP).toBeGreaterThanOrEqual(SHARP_THRESHOLD);
    expect(confident).toMatchObject({ route: "sharp", reason: "ewma_sharp_confident" });

    const confidentLarge = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({
        taskSummary: "Update 3 large modules", subtaskCount: 3, independentTargets: ["a.ts", "b.ts", "c.ts"], estimatedMinutes: 10,
      }),
      outcomes: strongHistory, run: baseRun, agent: baseAgent, activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: tracker,
    });
    expect(confidentLarge).toMatchObject({ route: "split", reason: "large_task_multi_target_split", recommendedConcurrency: 3 });

    const lowEwma = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({
        taskSummary: "Retry flaky modules", subtaskCount: 2, independentTargets: ["a.ts", "b.ts"], estimatedMinutes: 4,
      }),
      outcomes: Array.from({ length: 7 }, () => ({ success: false })),
      run: baseRun, agent: baseAgent, activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: tracker,
    });
    expect(lowEwma.metrics.effectiveN).toBeGreaterThanOrEqual(N_MIN);
    expect(lowEwma.metrics.posteriorP).toBeLessThan(SHARP_THRESHOLD);
    expect(lowEwma).toMatchObject({ route: "split", reason: "ewma_below_sharp_threshold", recommendedConcurrency: 2 });

    const forcedCold = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({ taskSummary: "Stuck after errors", subtaskCount: 1, consecutiveErrors: 2 }),
      outcomes: [], run: baseRun, agent: baseAgent, activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: tracker,
    });
    expect(forcedCold).toMatchObject({ route: "forced_split", reason: "consecutive_errors_threshold", recommendedConcurrency: 2 });
  });

  it("degrades split/forced_split to degrade_to_sharp under cooldown, insufficient headroom, or max groups", () => {
    const tracker = createProviderPacingTracker();
    const key = { adapterType: "pi_local", provider: "anthropic", model: "claude-sonnet-4-6" };
    tracker.recordAdapterFailure(key, {
      errorCode: "provider_overloaded",
      errorMessage: "429",
      errorMeta: { retryAfterSec: 30 },
    }, 1000);

    const cooled = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({ taskSummary: "Retry", subtaskCount: 3, consecutiveErrors: 2 }),
      outcomes: [],
      run: baseRun,
      agent: baseAgent,
      activeHarnessSliceCountForAgent: 0,
      parentFanoutGroupCount: 0,
      pacingTracker: tracker,
      nowMs: 2000,
    });
    expect(cooled.route).toBe("degrade_to_sharp");
    expect(cooled.degradedReason).toBe("provider_cooldown_active");

    const freshTracker = createProviderPacingTracker();
    const maxedGroups = evaluateRunHarnessRoute({
      request: harnessRouteRequestSchema.parse({ taskSummary: "Split", subtaskCount: 2, estimatedMinutes: 10 }),
      outcomes: [],
      run: baseRun,
      agent: baseAgent,
      activeHarnessSliceCountForAgent: 0,
      parentFanoutGroupCount: 3,
      maxGroupsPerRun: 3,
      pacingTracker: freshTracker,
    });
    expect(maxedGroups.route).toBe("degrade_to_sharp");
    expect(maxedGroups.degradedReason).toBe("max_fanout_groups_reached");

    const defaultAgent = { ...baseAgent, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } };
    const req = harnessRouteRequestSchema.parse({ taskSummary: "Split", subtaskCount: 2, estimatedMinutes: 10 });
    freshTracker.acquire("run-parent", key, "agent-1");

    const healthy = evaluateRunHarnessRoute({
      request: req, outcomes: [], run: baseRun, agent: defaultAgent,
      activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: freshTracker, nowMs: 1000,
    });
    expect(healthy.route).toBe("split");
    expect(healthy.metrics.remainingHeadroomPct).toBe(80);

    // Other agents on the same model do not collapse single-agent headroom when fleet cap is unset
    freshTracker.acquire("other-1", key, "agent-2");
    freshTracker.acquire("other-2", key, "agent-3");
    const multiAgentUnset = evaluateRunHarnessRoute({
      request: req, outcomes: [], run: baseRun, agent: defaultAgent,
      activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: freshTracker, nowMs: 1000,
    });
    expect(multiAgentUnset.route).toBe("split");
    expect(multiAgentUnset.metrics.remainingHeadroomPct).toBe(80);

    // Setting PAPERWORK_PROVIDER_MAX_INFLIGHT=3 saturates fleet (3 in flight >= 3) and degrades
    vi.stubEnv("PAPERWORK_PROVIDER_MAX_INFLIGHT", "3");
    const fleetSaturated = evaluateRunHarnessRoute({
      request: req, outcomes: [], run: baseRun, agent: defaultAgent,
      activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: freshTracker, nowMs: 1000,
    });
    expect(fleetSaturated.route).toBe("degrade_to_sharp");
    expect(fleetSaturated.degradedReason).toBe("provider_throttled");
    vi.unstubAllEnvs();

    // >=3 recent 429/overload failures collapse AIMD effectiveSlots=1 while parent holds 1 -> provider_throttled
    const overloadTracker = createProviderPacingTracker();
    overloadTracker.acquire("run-parent", key, "agent-1");
    for (let i = 0; i < 3; i += 1) {
      overloadTracker.recordAdapterFailure(key, { errorCode: "provider_rate_limited", errorMessage: "429" }, 1000 + i);
    }
    const aimdThrottled = evaluateRunHarnessRoute({
      request: req, outcomes: [], run: baseRun, agent: defaultAgent,
      activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: overloadTracker, nowMs: 2000,
    });
    expect(aimdThrottled.route).toBe("degrade_to_sharp");
    expect(aimdThrottled.degradedReason).toBe("provider_throttled");

    // Explicit retryAfterMs cooldown on default maxConcurrentRuns=1 agent degrades with provider_cooldown_active
    const cooldownTracker = createProviderPacingTracker();
    cooldownTracker.acquire("run-parent", key, "agent-1");
    cooldownTracker.recordAdapterFailure(key, { errorCode: "provider_overloaded", errorMessage: "429", errorMeta: { retryAfterMs: 15000 } }, 1000);
    const defaultCooled = evaluateRunHarnessRoute({
      request: req, outcomes: [], run: baseRun, agent: defaultAgent,
      activeHarnessSliceCountForAgent: 0, parentFanoutGroupCount: 0, pacingTracker: cooldownTracker, nowMs: 2000,
    });
    expect(defaultCooled.route).toBe("degrade_to_sharp");
    expect(defaultCooled.degradedReason).toBe("provider_cooldown_active");
  });

  it("validates disjoint writeTargets fail-closed against traversal, NUL, duplicates, and overlaps", () => {
    const root = path.resolve("/tmp/paperwork-workspace");

    expect(
      validateDisjointWriteTargets(root, [
        { id: "s1", writeTargets: ["src/a.ts"] },
        { id: "s2", writeTargets: ["src/b.ts"] },
        { id: "s3", writeTargets: [] },
      ]).ok,
    ).toBe(true);

    const dup = validateDisjointWriteTargets(root, [
      { id: "s1", writeTargets: [] },
      { id: "s1", writeTargets: [] },
    ]);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe("duplicate_slice_id");

    const traversal = validateDisjointWriteTargets(root, [
      { id: "s1", writeTargets: ["../../etc/passwd"] },
      { id: "s2", writeTargets: ["src/b.ts"] },
    ]);
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.code).toBe("invalid_write_target");

    const nulByte = validateDisjointWriteTargets(root, [
      { id: "s1", writeTargets: ["src/a\0.ts"] },
      { id: "s2", writeTargets: ["src/b.ts"] },
    ]);
    expect(nulByte.ok).toBe(false);
    if (!nulByte.ok) expect(nulByte.code).toBe("invalid_write_target");

    const parentChild = validateDisjointWriteTargets(root, [
      { id: "s1", writeTargets: ["src/routes"] },
      { id: "s2", writeTargets: ["src/routes/users.ts"] },
    ]);
    expect(parentChild.ok).toBe(false);
    if (!parentChild.ok) {
      expect(parentChild.code).toBe("overlapping_write_targets");
      expect(parentChild.conflicts).toHaveLength(1);
    }

    const exact = validateDisjointWriteTargets(root, [
      { id: "s1", writeTargets: ["./src/a.ts"] },
      { id: "s2", writeTargets: ["src/a.ts"] },
    ]);
    expect(exact.ok).toBe(false);
    if (!exact.ok) expect(exact.code).toBe("overlapping_write_targets");
  });
});
