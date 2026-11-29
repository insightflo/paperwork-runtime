import { describe, expect, it } from "vitest";
import { evaluateAgentTurnBudget } from "../services/agent-turn-budget.js";

describe("evaluateAgentTurnBudget", () => {
  it("continues when the turn count is comfortably within budget", () => {
    expect(evaluateAgentTurnBudget({ currentTurn: 2, maxTurns: 10 })).toEqual({
      action: "continue",
      remainingTurns: 8,
      reason: "within_turn_budget",
    });
  });

  it("warns wrap-up when remaining turns reach the default warning threshold", () => {
    expect(evaluateAgentTurnBudget({ currentTurn: 7, maxTurns: 10 })).toEqual({
      action: "warn_wrap_up",
      remainingTurns: 3,
      reason: "low_remaining_turns",
    });
  });

  it("warns wrap-up when the same tool repeats up to the default loop limit", () => {
    expect(
      evaluateAgentTurnBudget({ currentTurn: 2, maxTurns: 10, consecutiveSameToolCount: 3 }),
    ).toEqual({
      action: "warn_wrap_up",
      remainingTurns: 8,
      reason: "repeated_tool_loop_detected",
    });
  });

  it("force-stops when current turns reach the maximum", () => {
    expect(evaluateAgentTurnBudget({ currentTurn: 10, maxTurns: 10 })).toEqual({
      action: "force_stop",
      remainingTurns: 0,
      reason: "max_turns_reached",
    });
  });

  it("sanitizes negative and NaN currentTurn values to zero", () => {
    for (const currentTurn of [-4, Number.NaN]) {
      expect(evaluateAgentTurnBudget({ currentTurn, maxTurns: 10 })).toEqual({
        action: "continue",
        remainingTurns: 10,
        reason: "within_turn_budget",
      });
    }
  });

  it("sanitizes zero, negative, and NaN maxTurns values to one", () => {
    for (const maxTurns of [0, -2, Number.NaN]) {
      expect(evaluateAgentTurnBudget({ currentTurn: 0, maxTurns })).toEqual({
        action: "warn_wrap_up",
        remainingTurns: 1,
        reason: "low_remaining_turns",
      });
    }
  });

  it("clamps repeatToolLimit to a minimum of one", () => {
    for (const repeatToolLimit of [0, -2]) {
      expect(
        evaluateAgentTurnBudget({
          currentTurn: 2,
          maxTurns: 10,
          consecutiveSameToolCount: 0,
          repeatToolLimit,
        }),
      ).toEqual({
        action: "continue",
        remainingTurns: 8,
        reason: "within_turn_budget",
      });
    }
  });

  it("uses the default repeatToolLimit for non-finite values", () => {
    for (const repeatToolLimit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(
        evaluateAgentTurnBudget({
          currentTurn: 2,
          maxTurns: 10,
          consecutiveSameToolCount: 3,
          repeatToolLimit,
        }),
      ).toEqual({
        action: "warn_wrap_up",
        remainingTurns: 8,
        reason: "repeated_tool_loop_detected",
      });
    }
  });

  it("clamps warnRemainingTurns to a minimum of zero", () => {
    for (const warnRemainingTurns of [-1, -5]) {
      expect(
        evaluateAgentTurnBudget({
          currentTurn: 9,
          maxTurns: 10,
          warnRemainingTurns,
        }),
      ).toEqual({
        action: "continue",
        remainingTurns: 1,
        reason: "within_turn_budget",
      });
    }
  });

  it("uses the default warnRemainingTurns for non-finite values", () => {
    for (const warnRemainingTurns of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(
        evaluateAgentTurnBudget({
          currentTurn: 7,
          maxTurns: 10,
          warnRemainingTurns,
        }),
      ).toEqual({
        action: "warn_wrap_up",
        remainingTurns: 3,
        reason: "low_remaining_turns",
      });
    }
  });
});
