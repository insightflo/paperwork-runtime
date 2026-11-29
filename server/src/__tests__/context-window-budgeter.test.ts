import { describe, expect, it } from "vitest";
import {
  allocateContextWindow,
  type ContextSegment,
} from "../services/context-window-budgeter.js";

describe("allocateContextWindow", () => {
  it("handles empty segments when the available budget is zero", () => {
    expect(
      allocateContextWindow([], {
        modelMaxTokens: 0,
        reserveOutputTokens: 0,
      }),
    ).toEqual({
      availableInputTokens: 0,
      usedTokens: 0,
      remainingTokens: 0,
      includedIds: [],
      excludedIds: [],
      overflowRequiredTokens: 0,
    });
  });

  it("includes every segment in original order when all segments fit within budget", () => {
    const segments: ContextSegment[] = [
      { id: "system", role: "system", tokens: 20, required: true },
      { id: "history", role: "history", tokens: 30, priority: 2 },
      { id: "user", role: "user", tokens: 10, priority: 3 },
    ];

    expect(
      allocateContextWindow(segments, {
        modelMaxTokens: 100,
        reserveOutputTokens: 20,
      }),
    ).toEqual({
      availableInputTokens: 80,
      usedTokens: 60,
      remainingTokens: 20,
      includedIds: ["system", "history", "user"],
      excludedIds: [],
      overflowRequiredTokens: 0,
    });
  });

  it("always includes required segments and reports required overflow accurately", () => {
    const segments: ContextSegment[] = [
      { id: "required-system", role: "system", tokens: 30, required: true },
      { id: "optional-history", role: "history", tokens: 1, priority: 100 },
      { id: "required-instruction", role: "instruction", tokens: 40, required: true },
    ];

    expect(
      allocateContextWindow(segments, {
        modelMaxTokens: 60,
        reserveOutputTokens: 10,
      }),
    ).toEqual({
      availableInputTokens: 50,
      usedTokens: 70,
      remainingTokens: 0,
      includedIds: ["required-system", "required-instruction"],
      excludedIds: ["optional-history"],
      overflowRequiredTokens: 20,
    });
  });

  it("selects optional segments by descending priority with original-order tie breaks", () => {
    const segments: ContextSegment[] = [
      { id: "low", role: "history", tokens: 1, priority: 1 },
      { id: "high-first", role: "tool", tokens: 4, priority: 5 },
      { id: "high-second", role: "history", tokens: 2, priority: 5 },
      { id: "medium", role: "user", tokens: 1, priority: 3 },
    ];

    expect(
      allocateContextWindow(segments, {
        modelMaxTokens: 10,
        reserveOutputTokens: 5,
      }),
    ).toEqual({
      availableInputTokens: 5,
      usedTokens: 5,
      remainingTokens: 0,
      includedIds: ["high-first", "medium"],
      excludedIds: ["low", "high-second"],
      overflowRequiredTokens: 0,
    });
  });

  it("subtracts reserve output tokens and safety margin from the model maximum", () => {
    const segments: ContextSegment[] = [
      { id: "required", role: "system", tokens: 40, required: true },
      { id: "optional", role: "history", tokens: 30, priority: 1 },
    ];

    expect(
      allocateContextWindow(segments, {
        modelMaxTokens: 100.9,
        reserveOutputTokens: 20.2,
        safetyMarginTokens: 10.9,
      }),
    ).toEqual({
      availableInputTokens: 70,
      usedTokens: 70,
      remainingTokens: 0,
      includedIds: ["required", "optional"],
      excludedIds: [],
      overflowRequiredTokens: 0,
    });
  });

  it("clamps non-finite and negative budget config values before deriving input budget", () => {
    const nanConfig = allocateContextWindow([], {
      modelMaxTokens: Number.NaN,
      reserveOutputTokens: Number.NaN,
      safetyMarginTokens: Number.NaN,
    });

    expect(nanConfig.availableInputTokens).toBe(0);
    expect(Number.isFinite(nanConfig.availableInputTokens)).toBe(true);
    expect(allocateContextWindow([], {
      modelMaxTokens: Number.POSITIVE_INFINITY,
      reserveOutputTokens: 0,
      safetyMarginTokens: 0,
    }).availableInputTokens).toBe(0);
    expect(allocateContextWindow([], {
      modelMaxTokens: 50,
      reserveOutputTokens: Number.POSITIVE_INFINITY,
      safetyMarginTokens: Number.NaN,
    }).availableInputTokens).toBe(50);
    expect(allocateContextWindow([], {
      modelMaxTokens: 50,
      reserveOutputTokens: -20,
      safetyMarginTokens: -5,
    }).availableInputTokens).toBe(50);
  });

  it("sanitizes negative and non-finite token counts to zero", () => {
    const segments: ContextSegment[] = [
      { id: "negative", role: "history", tokens: -10, priority: 5 },
      { id: "nan", role: "tool", tokens: Number.NaN, priority: 4 },
      { id: "infinite", role: "instruction", tokens: Number.POSITIVE_INFINITY, priority: 3 },
      { id: "positive", role: "user", tokens: 2, priority: 1 },
    ];

    expect(
      allocateContextWindow(segments, {
        modelMaxTokens: 10,
        reserveOutputTokens: 0,
      }),
    ).toEqual({
      availableInputTokens: 10,
      usedTokens: 2,
      remainingTokens: 8,
      includedIds: ["negative", "nan", "infinite", "positive"],
      excludedIds: [],
      overflowRequiredTokens: 0,
    });
  });
});
