import { describe, expect, it } from "vitest";
import { collapseRepeatedLines } from "../services/repeated-line-collapser.js";

describe("collapseRepeatedLines", () => {
  it("leaves text without repeated consecutive lines untouched", () => {
    const input = "alpha\nbeta\ngamma";

    expect(collapseRepeatedLines(input)).toEqual({
      text: input,
      collapsedRuns: 0,
      linesRemoved: 0,
      charsSaved: 0,
    });
  });

  it("leaves a run of two untouched with the default minimum run length", () => {
    const input = "alpha\nalpha\nbeta";

    expect(collapseRepeatedLines(input)).toEqual({
      text: input,
      collapsedRuns: 0,
      linesRemoved: 0,
      charsSaved: 0,
    });
  });

  it("collapses a run of three repeated lines", () => {
    const input = "alpha\nalpha\nalpha\nbeta";
    const text = "alpha [repeated 3x]\nbeta";

    expect(collapseRepeatedLines(input)).toEqual({
      text,
      collapsedRuns: 1,
      linesRemoved: 2,
      charsSaved: Math.max(0, input.length - text.length),
    });
  });

  it("preserves blank line runs when ignoreBlankLines is true", () => {
    const input = "alpha\n\n\n\nbeta";

    expect(collapseRepeatedLines(input, { ignoreBlankLines: true })).toEqual({
      text: input,
      collapsedRuns: 0,
      linesRemoved: 0,
      charsSaved: 0,
    });
  });

  it("matches indented duplicates when trimForCompare is true", () => {
    const input = "alpha\n  alpha\n\talpha\nbeta";
    const text = "alpha [repeated 3x]\nbeta";

    expect(collapseRepeatedLines(input, { trimForCompare: true })).toEqual({
      text,
      collapsedRuns: 1,
      linesRemoved: 2,
      charsSaved: Math.max(0, input.length - text.length),
    });
  });

  it("normalizes CRLF line endings", () => {
    const result = collapseRepeatedLines("alpha\r\nbeta");

    expect(result.text).toBe("alpha\nbeta");
    expect(result.charsSaved).toBe(1);
  });

  it("clamps minRunLength values below two and NaN to two", () => {
    for (const minRunLength of [0, 1, Number.NaN]) {
      expect(collapseRepeatedLines("alpha\nalpha", { minRunLength }).text).toBe(
        "alpha [repeated 2x]",
      );
    }
  });
});
