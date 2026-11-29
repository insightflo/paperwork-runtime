import { describe, expect, it } from "vitest";
import {
  buildPiTurnBudgetExceededMessage,
  DEFAULT_PI_MAX_TURNS,
  DEFAULT_PI_PLAN_MAX_TURNS,
  resolvePiMaxTurns,
} from "./execute.js";

describe("pi_local turn budget config", () => {
  it("uses a finite default ceiling and preserves explicit overrides", () => {
    expect(DEFAULT_PI_MAX_TURNS).toBe(60);
    expect(resolvePiMaxTurns({})).toBe(60);
    expect(resolvePiMaxTurns({ maxTurns: 12 })).toBe(12);
    expect(resolvePiMaxTurns({ maxTurnsPerRun: 21 })).toBe(21);
  });

  it("treats explicit zero as an uncapped override", () => {
    expect(resolvePiMaxTurns({ maxTurns: 0 })).toBe(0);
    expect(resolvePiMaxTurns({ maxTurnsPerRun: 0 })).toBe(0);
    expect(resolvePiMaxTurns({ maxTurns: Number.NaN })).toBe(60);
  });

  it("caps PLAN tasks at 25 turns only when no explicit override is set", () => {
    expect(DEFAULT_PI_PLAN_MAX_TURNS).toBe(25);
    expect(resolvePiMaxTurns({ taskTitle: "[PLAN] Mission" })).toBe(25);
    expect(resolvePiMaxTurns({ taskTitle: "  [plan] Mission" })).toBe(25);
    expect(resolvePiMaxTurns({ taskTitle: "[PLAN] Mission", maxTurns: 12 })).toBe(12);
    expect(resolvePiMaxTurns({ taskTitle: "[PLAN] Mission", maxTurns: 0 })).toBe(0);
    expect(resolvePiMaxTurns({ taskTitle: "[PLAN] Mission", maxTurnsPerRun: 21 })).toBe(21);
    expect(resolvePiMaxTurns({ taskTitle: "[PLAN] Mission", maxTurns: Number.NaN })).toBe(25);
  });

  it("uses the Paperwork brand in the turn-budget error", () => {
    expect(buildPiTurnBudgetExceededMessage(25)).toBe(
      "Pi reached the Paperwork turn budget of 25 turns and was aborted",
    );
  });
});
