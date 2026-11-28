import { describe, expect, it } from "vitest";
import { comparePromptSectionSnapshots } from "../services/prompt-section-stats.js";

describe("comparePromptSectionSnapshots", () => {
  it("reports positive savings with rounded percentages and estimated tokens", () => {
    const report = comparePromptSectionSnapshots(
      { system: 1_000, context: 500 },
      { system: 600, context: 400 },
    );

    expect(report).toEqual({
      totalBeforeChars: 1_500,
      totalAfterChars: 1_000,
      totalSavedChars: 500,
      totalReductionPct: 33.3,
      estimatedSavedTokens: 125,
      sections: [
        {
          section: "system",
          beforeChars: 1_000,
          afterChars: 600,
          savedChars: 400,
          reductionPct: 40,
        },
        {
          section: "context",
          beforeChars: 500,
          afterChars: 400,
          savedChars: 100,
          reductionPct: 20,
        },
      ],
    });
  });

  it("includes added and removed sections in the union of snapshot keys", () => {
    const report = comparePromptSectionSnapshots(
      { existing: 200, removed: 100 },
      { existing: 150, added: 80 },
    );

    expect(report.totalBeforeChars).toBe(300);
    expect(report.totalAfterChars).toBe(230);
    expect(report.totalSavedChars).toBe(70);
    expect(report.totalReductionPct).toBe(23.3);
    expect(report.estimatedSavedTokens).toBe(17);
    expect(report.sections).toEqual([
      {
        section: "removed",
        beforeChars: 100,
        afterChars: 0,
        savedChars: 100,
        reductionPct: 100,
      },
      {
        section: "existing",
        beforeChars: 200,
        afterChars: 150,
        savedChars: 50,
        reductionPct: 25,
      },
      {
        section: "added",
        beforeChars: 0,
        afterChars: 80,
        savedChars: -80,
        reductionPct: 0,
      },
    ]);
  });

  it("reports negative savings when a section grows", () => {
    const report = comparePromptSectionSnapshots(
      { retrieval: 200 },
      { retrieval: 260 },
    );

    expect(report.totalSavedChars).toBe(-60);
    expect(report.totalReductionPct).toBe(-30);
    expect(report.estimatedSavedTokens).toBe(0);
    expect(report.sections).toEqual([
      {
        section: "retrieval",
        beforeChars: 200,
        afterChars: 260,
        savedChars: -60,
        reductionPct: -30,
      },
    ]);
  });

  it("sanitizes negative and NaN counts and uses zero reduction for zero baselines", () => {
    const report = comparePromptSectionSnapshots(
      { negative: -25, missingBaseline: Number.NaN, zero: 0 },
      { negative: 50, missingBaseline: 20, zero: 0 },
    );

    expect(report.totalBeforeChars).toBe(0);
    expect(report.totalAfterChars).toBe(70);
    expect(report.totalSavedChars).toBe(-70);
    expect(report.totalReductionPct).toBe(0);
    expect(report.estimatedSavedTokens).toBe(0);
    expect(report.sections.every((section) => section.reductionPct === 0)).toBe(true);
    expect(report.sections).toEqual([
      {
        section: "zero",
        beforeChars: 0,
        afterChars: 0,
        savedChars: 0,
        reductionPct: 0,
      },
      {
        section: "missingBaseline",
        beforeChars: 0,
        afterChars: 20,
        savedChars: -20,
        reductionPct: 0,
      },
      {
        section: "negative",
        beforeChars: 0,
        afterChars: 50,
        savedChars: -50,
        reductionPct: 0,
      },
    ]);
  });

  it("sorts sections by savings descending and breaks ties by section name ascending", () => {
    const report = comparePromptSectionSnapshots(
      { beta: 100, alpha: 100, gamma: 100, zeta: 50 },
      { beta: 50, alpha: 50, gamma: 75, zeta: 50 },
    );

    expect(report.sections.map((section) => section.section)).toEqual([
      "alpha",
      "beta",
      "gamma",
      "zeta",
    ]);
  });

  it("returns an empty zeroed report for empty snapshots", () => {
    expect(comparePromptSectionSnapshots({}, {})).toEqual({
      totalBeforeChars: 0,
      totalAfterChars: 0,
      totalSavedChars: 0,
      totalReductionPct: 0,
      estimatedSavedTokens: 0,
      sections: [],
    });
  });
});
