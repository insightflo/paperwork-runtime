import { describe, expect, it } from "vitest";
import { DEFAULT_PI_MAX_TURNS, resolvePiMaxTurns } from "./execute.js";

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
});
