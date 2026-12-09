import { describe, expect, it } from "vitest";
import { resolvePiPerCallTimeFuseConfig } from "./per-call-time-fuse.js";
import { FANOUT_TIMEOUT_MS } from "./run-harness-extension.js";

describe("resolvePiPerCallTimeFuseConfig timer-safe values", () => {
  it("clamps fractional positive millisecond budgets up to one millisecond instead of disabling the fuse", () => {
    const resolved = resolvePiPerCallTimeFuseConfig({
      perCallTimeFuse: {
        defaultBudgetMs: 0.5,
        profiles: { long: 0.5 },
        profile: "long",
        toolProfiles: { build: "long" },
      },
    });

    expect(resolved).toEqual({
      defaultBudgetMs: 1,
      profileBudgetMs: 1,
      toolBudgetsMs: { harness_fanout: 540_000, build: 1 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    });
  });

  it("defaults harness_fanout above its HTTP timeout while other tools stay on the default fuse", () => {
    const resolved = resolvePiPerCallTimeFuseConfig({});

    expect(resolved.toolBudgetsMs.harness_fanout).toBe(540_000);
    expect(resolved.toolBudgetsMs.harness_fanout).toBeGreaterThan(FANOUT_TIMEOUT_MS);
    expect(resolved.toolBudgetsMs.bash).toBeUndefined();
    expect(resolved.defaultBudgetMs).toBe(300_000);
  });

  it("lets an explicit harness_fanout tool profile override the built-in default", () => {
    const resolved = resolvePiPerCallTimeFuseConfig({
      perCallTimeFuse: {
        profiles: { tight: 120_000 },
        toolProfiles: { harness_fanout: "tight" },
      },
    });

    expect(resolved.toolBudgetsMs.harness_fanout).toBe(120_000);
  });
});
