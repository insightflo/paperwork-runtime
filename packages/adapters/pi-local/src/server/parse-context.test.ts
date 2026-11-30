import { describe, expect, it } from "vitest";
import { parsePiJsonl } from "./parse.js";

function turnEnd(input: number, cacheRead: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "turn_end",
    message: {
      role: "assistant",
      content: "done",
      ...overrides,
      usage: {
        input,
        output: 1,
        cacheRead,
        cost: { total: 0 },
      },
    },
  });
}

describe("parsePiJsonl per-turn context accounting", () => {
  it("keeps cumulative cached input intact while reporting peak and last context for a flat 15-turn run", () => {
    const stdout = Array.from({ length: 15 }, () => turnEnd(0, 20_000)).join("\n");

    const parsed = parsePiJsonl(stdout);

    expect(parsed.usage.inputTokens).toBe(0);
    expect(parsed.usage.cachedInputTokens).toBe(300_000);
    expect(parsed.usage.outputTokens).toBe(15);
    expect(parsed.usage.peakTurnContextTokens).toBe(20_000);
    expect(parsed.usage.lastTurnContextTokens).toBe(20_000);
  });

  it("reports the true peak and final turn context for a growing multi-turn run", () => {
    const stdout = [
      turnEnd(1_000, 1_000),
      turnEnd(2_000, 10_000),
      turnEnd(500, 7_500),
    ].join("\n");

    const parsed = parsePiJsonl(stdout);

    expect(parsed.usage.inputTokens).toBe(3_500);
    expect(parsed.usage.cachedInputTokens).toBe(18_500);
    expect(parsed.usage.peakTurnContextTokens).toBe(12_000);
    expect(parsed.usage.lastTurnContextTokens).toBe(8_000);
  });

  it("preserves the last non-zero turn context across trailing zero-usage and error turns", () => {
    const stdout = [
      turnEnd(2_000, 18_000),
      turnEnd(0, 0),
      turnEnd(0, 0, {
        status: "error",
        stopReason: "error",
        errorMessage: "provider request failed",
      }),
    ].join("\n");

    const parsed = parsePiJsonl(stdout);

    expect(parsed.errors).toEqual(["provider request failed"]);
    expect(parsed.usage.peakTurnContextTokens).toBe(20_000);
    expect(parsed.usage.lastTurnContextTokens).toBe(20_000);
  });
});
