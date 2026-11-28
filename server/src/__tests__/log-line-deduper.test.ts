import { describe, expect, it } from "vitest";
import { dedupeConsecutiveLogLines } from "../services/log-line-deduper.js";

describe("dedupeConsecutiveLogLines", () => {
  it("returns an empty result for empty input", () => {
    expect(dedupeConsecutiveLogLines("")).toEqual({
      text: "",
      inputLines: 0,
      outputLines: 0,
      collapsedLines: 0,
    });
  });

  it("emits every line verbatim when there are no consecutive repeats", () => {
    expect(dedupeConsecutiveLogLines("alpha\nbeta\ngamma")).toEqual({
      text: "alpha\nbeta\ngamma",
      inputLines: 3,
      outputLines: 3,
      collapsedLines: 0,
    });
  });

  it("collapses exact consecutive repeats by default", () => {
    expect(dedupeConsecutiveLogLines("alpha\nalpha\nalpha\nbeta")).toEqual({
      text: "alpha  [... repeated 2 more times]\nbeta",
      inputLines: 4,
      outputLines: 2,
      collapsedLines: 2,
    });
  });

  it("honors the minRepeatToCollapse threshold", () => {
    expect(
      dedupeConsecutiveLogLines("same\nsame", { minRepeatToCollapse: 3 }),
    ).toEqual({
      text: "same\nsame",
      inputLines: 2,
      outputLines: 2,
      collapsedLines: 0,
    });

    expect(
      dedupeConsecutiveLogLines("same\nsame\nsame", { minRepeatToCollapse: 3 }),
    ).toEqual({
      text: "same  [... repeated 2 more times]",
      inputLines: 3,
      outputLines: 1,
      collapsedLines: 2,
    });
  });

  it("collapses timestamped repeats when stripLeadingTimestamps is true", () => {
    const result = dedupeConsecutiveLogLines(
      "2026-01-01T00:00:00Z worker ready\n" +
        "2026-01-01 00:00:01.123 worker ready\n" +
        "[00:00:02] worker ready",
      { stripLeadingTimestamps: true },
    );

    expect(result).toEqual({
      text: "2026-01-01T00:00:00Z worker ready  [... repeated 2 more times]",
      inputLines: 3,
      outputLines: 1,
      collapsedLines: 2,
    });
  });

  it("normalizes CRLF line endings before deduplicating", () => {
    expect(dedupeConsecutiveLogLines("alpha\r\nalpha\r\nbeta")).toEqual({
      text: "alpha  [... repeated 1 more times]\nbeta",
      inputLines: 3,
      outputLines: 2,
      collapsedLines: 1,
    });
  });

  it("reports accurate line counts across collapsed and uncollapsed runs", () => {
    const result = dedupeConsecutiveLogLines(
      "one\ntwo\ntwo\nthree\nthree\nthree\nfour",
      { minRepeatToCollapse: 3 },
    );

    expect(result).toEqual({
      text: "one\ntwo\ntwo\nthree  [... repeated 2 more times]\nfour",
      inputLines: 7,
      outputLines: 5,
      collapsedLines: 2,
    });
  });
});
