import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHARS_PER_TOKEN,
  DEFAULT_PROMPT_CRITICAL_CHARS,
  DEFAULT_PROMPT_WARN_CHARS,
  summarizePromptBudget,
} from "../services/prompt-budget-telemetry.js";

describe("summarizePromptBudget", () => {
  it("returns an empty ok summary for empty input", () => {
    expect(summarizePromptBudget([])).toEqual({
      totalChars: 0,
      estimatedTokens: 0,
      level: "ok",
      topDrivers: [],
    });
  });

  it("aggregates duplicate section names before ranking drivers", () => {
    expect(summarizePromptBudget([
      { name: "instructions", chars: 10 },
      { name: "workspace", chars: 5 },
      { name: "instructions", chars: 15 },
    ])).toEqual({
      totalChars: 30,
      estimatedTokens: 8,
      level: "ok",
      topDrivers: [
        { name: "instructions", chars: 25, sharePct: 83.3 },
        { name: "workspace", chars: 5, sharePct: 16.7 },
      ],
    });
  });

  it("clamps negative and NaN character counts to zero", () => {
    expect(summarizePromptBudget([
      { name: "zulu", chars: -5 },
      { name: "alpha", chars: Number.NaN },
      { name: "main", chars: 20 },
    ])).toEqual({
      totalChars: 20,
      estimatedTokens: 5,
      level: "ok",
      topDrivers: [
        { name: "main", chars: 20, sharePct: 100 },
        { name: "alpha", chars: 0, sharePct: 0 },
        { name: "zulu", chars: 0, sharePct: 0 },
      ],
    });
  });

  it.each([
    { totalChars: 9, level: "ok" },
    { totalChars: 10, level: "warn" },
    { totalChars: 19, level: "warn" },
    { totalChars: 20, level: "critical" },
  ])("classifies totalChars $totalChars as $level at inclusive custom thresholds", ({ totalChars, level }) => {
    expect(summarizePromptBudget(
      [{ name: "prompt", chars: totalChars }],
      { warnChars: 10, criticalChars: 20 },
    ).level).toBe(level);
  });

  it("normalizes inverted warn and critical thresholds before classification", () => {
    expect(summarizePromptBudget(
      [{ name: "prompt", chars: 15 }],
      { warnChars: 20, criticalChars: 10 },
    ).level).toBe("critical");
    expect(summarizePromptBudget(
      [{ name: "prompt", chars: 5 }],
      { warnChars: 20, criticalChars: 10 },
    ).level).toBe("ok");
  });

  it("estimates tokens with the exported chars-per-token constant", () => {
    expect(DEFAULT_CHARS_PER_TOKEN).toBe(4);
    expect(summarizePromptBudget([
      { name: "prompt", chars: DEFAULT_CHARS_PER_TOKEN * 2 + 1 },
    ]).estimatedTokens).toBe(3);
  });

  it("uses the default warn and critical thresholds", () => {
    expect(DEFAULT_PROMPT_WARN_CHARS).toBe(24_000);
    expect(DEFAULT_PROMPT_CRITICAL_CHARS).toBe(48_000);
    expect(summarizePromptBudget([{ name: "prompt", chars: 23_999 }]).level).toBe("ok");
    expect(summarizePromptBudget([{ name: "prompt", chars: 24_000 }]).level).toBe("warn");
    expect(summarizePromptBudget([{ name: "prompt", chars: 47_999 }]).level).toBe("warn");
    expect(summarizePromptBudget([{ name: "prompt", chars: 48_000 }]).level).toBe("critical");
  });

  it("sorts equal character counts by ascending section name", () => {
    const summary = summarizePromptBudget([
      { name: "gamma", chars: 10 },
      { name: "alpha", chars: 10 },
      { name: "zeta", chars: 11 },
      { name: "beta", chars: 10 },
    ], { topN: 4 });

    expect(summary.topDrivers.map((driver) => driver.name)).toEqual([
      "zeta",
      "alpha",
      "beta",
      "gamma",
    ]);
  });

  it("slices top drivers to the requested topN", () => {
    const sections = [
      { name: "one", chars: 40 },
      { name: "two", chars: 30 },
      { name: "three", chars: 20 },
      { name: "four", chars: 10 },
    ];

    expect(summarizePromptBudget(sections).topDrivers.map((driver) => driver.name))
      .toEqual(["one", "two", "three"]);
    expect(summarizePromptBudget(sections, { topN: 2 }).topDrivers.map((driver) => driver.name))
      .toEqual(["one", "two"]);
    expect(summarizePromptBudget(sections, { topN: 0 }).topDrivers).toEqual([]);
  });

  it("rounds driver share percentages to one decimal place", () => {
    const summary = summarizePromptBudget([
      { name: "a", chars: 1 },
      { name: "b", chars: 2 },
    ]);

    expect(summary.topDrivers).toEqual([
      { name: "b", chars: 2, sharePct: 66.7 },
      { name: "a", chars: 1, sharePct: 33.3 },
    ]);
  });

  it("returns zero shares when all sanitized counts total zero", () => {
    expect(summarizePromptBudget([
      { name: "empty", chars: 0 },
      { name: "invalid", chars: -1 },
    ]).topDrivers).toEqual([
      { name: "empty", chars: 0, sharePct: 0 },
      { name: "invalid", chars: 0, sharePct: 0 },
    ]);
  });
});
