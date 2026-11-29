import { describe, expect, it } from "vitest";
import { diffPromptTokenSnapshots } from "../services/prompt-token-diff.js";

describe("diffPromptTokenSnapshots", () => {
  it("returns an empty summary for empty snapshots", () => {
    expect(diffPromptTokenSnapshots([], [])).toEqual({
      totalBefore: 0,
      totalAfter: 0,
      totalDelta: 0,
      totalDeltaPct: 0,
      addedSections: [],
      removedSections: [],
      deltas: [],
    });
  });

  it("reports added and removed sections in ascending order", () => {
    const summary = diffPromptTokenSnapshots(
      [
        { section: "removed-z", tokens: 40 },
        { section: "shared", tokens: 100 },
        { section: "removed-a", tokens: 20 },
      ],
      [
        { section: "added-z", tokens: 30 },
        { section: "shared", tokens: 100 },
        { section: "added-a", tokens: 10 },
      ],
    );

    expect(summary.addedSections).toEqual(["added-a", "added-z"]);
    expect(summary.removedSections).toEqual(["removed-a", "removed-z"]);
    expect(summary.totalBefore).toBe(160);
    expect(summary.totalAfter).toBe(140);
    expect(summary.totalDelta).toBe(-20);
    expect(summary.totalDeltaPct).toBe(-12.5);
  });

  it("calculates growth and reduction percentages", () => {
    const summary = diffPromptTokenSnapshots(
      [
        { section: "growth", tokens: 200 },
        { section: "reduction", tokens: 200 },
      ],
      [
        { section: "growth", tokens: 250 },
        { section: "reduction", tokens: 150 },
      ],
    );

    const growth = summary.deltas.find((delta) => delta.section === "growth");
    const reduction = summary.deltas.find((delta) => delta.section === "reduction");

    expect(growth).toMatchObject({ deltaTokens: 50, deltaPct: 25 });
    expect(reduction).toMatchObject({ deltaTokens: -50, deltaPct: -25 });
  });

  it("aggregates duplicate section names before diffing", () => {
    const summary = diffPromptTokenSnapshots(
      [
        { section: "instructions", tokens: 100 },
        { section: "instructions", tokens: 50 },
      ],
      [
        { section: "instructions", tokens: 180 },
        { section: "instructions", tokens: 20 },
      ],
    );

    expect(summary.deltas).toEqual([
      {
        section: "instructions",
        beforeTokens: 150,
        afterTokens: 200,
        deltaTokens: 50,
        deltaPct: 33.3,
      },
    ]);
    expect(summary.totalBefore).toBe(150);
    expect(summary.totalAfter).toBe(200);
  });

  it("sorts deltas by absolute token change and then section name", () => {
    const summary = diffPromptTokenSnapshots(
      [
        { section: "zeta", tokens: 20 },
        { section: "beta", tokens: 100 },
        { section: "gamma", tokens: 40 },
      ],
      [
        { section: "alpha", tokens: 10 },
        { section: "zeta", tokens: 10 },
        { section: "beta", tokens: 130 },
        { section: "gamma", tokens: 40 },
      ],
    );

    expect(summary.deltas.map((delta) => delta.section)).toEqual([
      "beta",
      "alpha",
      "zeta",
      "gamma",
    ]);
  });

  it("sanitizes negative and NaN token counts to zero", () => {
    const summary = diffPromptTokenSnapshots(
      [
        { section: "negative", tokens: -25 },
        { section: "nan", tokens: Number.NaN },
        { section: "finite", tokens: 10 },
      ],
      [
        { section: "negative", tokens: 5 },
        { section: "nan", tokens: 7 },
        { section: "finite", tokens: Number.NaN },
      ],
    );

    expect(summary.totalBefore).toBe(10);
    expect(summary.totalAfter).toBe(12);
    expect(summary.totalDelta).toBe(2);
    expect(summary.totalDeltaPct).toBe(20);
    expect(summary.deltas.find((delta) => delta.section === "negative")).toMatchObject({
      beforeTokens: 0,
      afterTokens: 5,
      deltaTokens: 5,
      deltaPct: 100,
    });
    expect(summary.deltas.find((delta) => delta.section === "nan")).toMatchObject({
      beforeTokens: 0,
      afterTokens: 7,
      deltaTokens: 7,
      deltaPct: 100,
    });
    expect(summary.deltas.find((delta) => delta.section === "finite")).toMatchObject({
      beforeTokens: 10,
      afterTokens: 0,
      deltaTokens: -10,
      deltaPct: -100,
    });
  });
});
