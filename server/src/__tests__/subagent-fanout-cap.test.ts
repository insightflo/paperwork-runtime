import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_FANOUT,
  evaluateSubagentFanoutCap,
  type SubagentFanoutInput,
} from "../services/subagent-fanout-cap.js";

function evaluate(overrides: Partial<SubagentFanoutInput>) {
  return evaluateSubagentFanoutCap({
    requestedCount: 0,
    activeCount: 0,
    remainingHeadroomPct: 100,
    ...overrides,
  });
}

describe("evaluateSubagentFanoutCap", () => {
  it("allows the full request when capacity and headroom are available", () => {
    const decision = evaluate({ requestedCount: 3, activeCount: 1 });

    expect(decision).toEqual({
      allowedToSpawn: 3,
      effectiveCap: DEFAULT_MAX_FANOUT,
      throttled: false,
      reason: "normal_headroom_within_effective_cap",
    });
  });

  it("subtracts active subagents from the available fanout slots", () => {
    const decision = evaluate({ requestedCount: 4, activeCount: 2 });

    expect(decision).toEqual({
      allowedToSpawn: 2,
      effectiveCap: 4,
      throttled: true,
      reason: "normal_headroom_partially_throttled",
    });
  });

  it("caps fanout at two when remaining headroom is at most 25 percent", () => {
    const decision = evaluate({
      requestedCount: 4,
      remainingHeadroomPct: 25,
      maxFanout: 5,
    });

    expect(decision).toEqual({
      allowedToSpawn: 2,
      effectiveCap: 2,
      throttled: true,
      reason: "low_headroom_partially_throttled",
    });
  });

  it("caps fanout at one when remaining headroom is at most 10 percent", () => {
    const decision = evaluate({
      requestedCount: 3,
      remainingHeadroomPct: 10,
    });

    expect(decision).toEqual({
      allowedToSpawn: 1,
      effectiveCap: 1,
      throttled: true,
      reason: "critical_headroom_partially_throttled",
    });
  });

  it("lets free local adapters bypass headroom throttling without bypassing maxFanout", () => {
    const unthrottled = evaluate({
      requestedCount: 4,
      remainingHeadroomPct: 0,
      maxFanout: 4,
      isFreeLocalAdapter: true,
    });
    const capped = evaluate({
      requestedCount: 5,
      remainingHeadroomPct: 0,
      maxFanout: 4,
      isFreeLocalAdapter: true,
    });

    expect(unthrottled).toEqual({
      allowedToSpawn: 4,
      effectiveCap: 4,
      throttled: false,
      reason: "free_local_adapter_within_effective_cap",
    });
    expect(capped).toEqual({
      allowedToSpawn: 4,
      effectiveCap: 4,
      throttled: true,
      reason: "free_local_adapter_partially_throttled",
    });
  });

  it("sanitizes negative and NaN inputs before evaluating the cap", () => {
    const negativeRequested = evaluate({ requestedCount: -3 });
    const decision = evaluate({
      requestedCount: Number.NaN,
      activeCount: Number.NaN,
      remainingHeadroomPct: Number.NaN,
      maxFanout: -2,
    });

    expect(negativeRequested).toEqual({
      allowedToSpawn: 0,
      effectiveCap: 4,
      throttled: false,
      reason: "normal_headroom_no_spawn_requested",
    });
    expect(decision).toEqual({
      allowedToSpawn: 0,
      effectiveCap: 1,
      throttled: false,
      reason: "critical_headroom_no_spawn_requested",
    });
  });

  it("clamps headroom percentages into the zero to one hundred range", () => {
    const highHeadroom = evaluate({
      requestedCount: 2,
      remainingHeadroomPct: 250,
    });
    const lowHeadroom = evaluate({
      requestedCount: 2,
      remainingHeadroomPct: -1,
    });

    expect(highHeadroom).toMatchObject({
      allowedToSpawn: 2,
      effectiveCap: 4,
      throttled: false,
    });
    expect(lowHeadroom).toMatchObject({
      allowedToSpawn: 1,
      effectiveCap: 1,
      throttled: true,
    });
  });
});
