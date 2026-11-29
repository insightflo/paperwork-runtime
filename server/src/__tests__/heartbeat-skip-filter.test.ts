import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_CONSECUTIVE_SKIPS,
  evaluateNoOpHeartbeatSkip,
  type HeartbeatSkipInput,
} from "../services/heartbeat-skip-filter.js";

function input(overrides: Partial<HeartbeatSkipInput> = {}): HeartbeatSkipInput {
  return {
    previousStateHash: "state-hash-v1",
    currentStateHash: "state-hash-v1",
    hasUserMessage: false,
    hasNewFailure: false,
    consecutiveSkips: 0,
    ...overrides,
  };
}

describe("evaluateNoOpHeartbeatSkip", () => {
  it("increments consecutive skips when the heartbeat state is unchanged", () => {
    expect(evaluateNoOpHeartbeatSkip(input({ consecutiveSkips: 2 }))).toEqual({
      skip: true,
      reason: "unchanged_state_noop",
      nextConsecutiveSkips: 3,
    });
  });

  it("never skips when a user message is present", () => {
    expect(evaluateNoOpHeartbeatSkip(input({ hasUserMessage: true, consecutiveSkips: 2 }))).toEqual({
      skip: false,
      reason: "user_message_present",
      nextConsecutiveSkips: 0,
    });
  });

  it("never skips when a new failure is present", () => {
    expect(evaluateNoOpHeartbeatSkip(input({ hasNewFailure: true, consecutiveSkips: 2 }))).toEqual({
      skip: false,
      reason: "new_failure_present",
      nextConsecutiveSkips: 0,
    });
  });

  it("never skips when the state hash changed", () => {
    expect(evaluateNoOpHeartbeatSkip(input({ currentStateHash: "state-hash-v2", consecutiveSkips: 2 }))).toEqual({
      skip: false,
      reason: "state_changed",
      nextConsecutiveSkips: 0,
    });
  });

  it("never skips without a prior state baseline", () => {
    expect(evaluateNoOpHeartbeatSkip(input({ previousStateHash: null, consecutiveSkips: 2 }))).toEqual({
      skip: false,
      reason: "no_prior_baseline",
      nextConsecutiveSkips: 0,
    });
  });

  it("refreshes instead of skipping at the default consecutive-skip limit", () => {
    expect(evaluateNoOpHeartbeatSkip(input({ consecutiveSkips: DEFAULT_MAX_CONSECUTIVE_SKIPS }))).toEqual({
      skip: false,
      reason: "max_consecutive_skips_reached",
      nextConsecutiveSkips: 0,
    });
  });

  it("honors a custom maxConsecutiveSkips periodic refresh boundary", () => {
    expect(evaluateNoOpHeartbeatSkip(input({ consecutiveSkips: 1, maxConsecutiveSkips: 2 }))).toEqual({
      skip: true,
      reason: "unchanged_state_noop",
      nextConsecutiveSkips: 2,
    });
    expect(evaluateNoOpHeartbeatSkip(input({ consecutiveSkips: 2, maxConsecutiveSkips: 2 }))).toEqual({
      skip: false,
      reason: "max_consecutive_skips_reached",
      nextConsecutiveSkips: 0,
    });
  });
});
