import { describe, expect, it } from "vitest";
import { resolvePiPerCallTimeFuseConfig } from "./per-call-time-fuse.js";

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
      toolBudgetsMs: { build: 1 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    });
  });
});
