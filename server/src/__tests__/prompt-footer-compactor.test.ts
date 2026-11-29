import { describe, expect, it } from "vitest";
import { compactPromptFooter } from "../services/prompt-footer-compactor.js";

describe("compactPromptFooter", () => {
  it("returns a clean footer unchanged", () => {
    const footer = "alpha\nbeta\n\ngamma";

    expect(compactPromptFooter(footer)).toEqual({
      text: footer,
      compacted: false,
      charsSaved: 0,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });

  it("normalizes CRLF line endings", () => {
    const footer = "alpha\r\n\r\nbeta";

    expect(compactPromptFooter(footer)).toEqual({
      text: "alpha\n\nbeta",
      compacted: true,
      charsSaved: 2,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });

  it("collapses runs of duplicate blank lines into one blank line", () => {
    const footer = "alpha\n\n\n\nbeta\n\n\ngamma";

    expect(compactPromptFooter(footer)).toEqual({
      text: "alpha\n\nbeta\n\ngamma",
      compacted: true,
      charsSaved: 3,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });

  it("removes consecutive repeated non-empty lines using trimmed comparison", () => {
    const footer = "alpha\nalpha\n  alpha  \nbeta\nbeta\n\ngamma\nbeta\ngamma";

    const result = compactPromptFooter(footer);

    expect(result).toEqual({
      text: "alpha\nbeta\n\ngamma\nbeta\ngamma",
      compacted: true,
      charsSaved: footer.length - "alpha\nbeta\n\ngamma\nbeta\ngamma".length,
      duplicateLinesRemoved: 3,
      truncated: false,
    });
  });

  it("does not remove non-consecutive repeated lines", () => {
    const footer = "alpha\nbeta\nalpha";

    expect(compactPromptFooter(footer)).toEqual({
      text: footer,
      compacted: false,
      charsSaved: 0,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });

  it("preserves a single trailing newline as a no-op", () => {
    const footer = "alpha\n";

    expect(compactPromptFooter(footer)).toEqual({
      text: footer,
      compacted: false,
      charsSaved: 0,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });

  it("collapses trailing blank-line runs while preserving one blank line", () => {
    const footer = "alpha\n\n\n\n";

    expect(compactPromptFooter(footer)).toEqual({
      text: "alpha\n\n",
      compacted: true,
      charsSaved: 2,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });

  it("collapses leading blank-line runs while preserving one blank line", () => {
    const footer = "\n\n\nalpha";

    expect(compactPromptFooter(footer)).toEqual({
      text: "\nalpha",
      compacted: true,
      charsSaved: 2,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });

  it("truncates long footers with the truncation suffix within maxFooterChars", () => {
    const footer = "abcdefghijklmnopqrstuvwxyz0123456789";
    const result = compactPromptFooter(footer, { maxFooterChars: 30 });

    expect(result).toEqual({
      text: "abcdefghijklmnop...[truncated]",
      compacted: true,
      charsSaved: footer.length - 30,
      duplicateLinesRemoved: 0,
      truncated: true,
    });
    expect(result.text).toHaveLength(30);
  });

  it("hard slices without the suffix when maxFooterChars is below the suffix length", () => {
    const footer = "abcdefghijklmnopqrstuvwxyz";

    expect(compactPromptFooter(footer, { maxFooterChars: 10 })).toEqual({
      text: "abcdefghij",
      compacted: true,
      charsSaved: footer.length - 10,
      duplicateLinesRemoved: 0,
      truncated: true,
    });
  });

  it("supports a zero maxFooterChars limit", () => {
    const footer = "non-empty footer";

    expect(compactPromptFooter(footer, { maxFooterChars: 0 })).toEqual({
      text: "",
      compacted: true,
      charsSaved: footer.length,
      duplicateLinesRemoved: 0,
      truncated: true,
    });
  });

  it("does not mark text as truncated when it already fits the limit", () => {
    const footer = "short footer";

    expect(compactPromptFooter(footer, { maxFooterChars: footer.length })).toEqual({
      text: footer,
      compacted: false,
      charsSaved: 0,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });

  it("ignores invalid maxFooterChars values", () => {
    const footer = "footer that should remain intact";

    for (const maxFooterChars of [-1, 10.5, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(compactPromptFooter(footer, { maxFooterChars })).toEqual({
        text: footer,
        compacted: false,
        charsSaved: 0,
        duplicateLinesRemoved: 0,
        truncated: false,
      });
    }
  });

  it("honors disabled blank-line and repeated-line options while still normalizing CRLF", () => {
    const footer = "alpha\r\n\r\n\r\nalpha\nalpha\nbeta";

    expect(compactPromptFooter(footer, {
      stripDuplicateBlankLines: false,
      collapseRepeatedLines: false,
    })).toEqual({
      text: "alpha\n\n\nalpha\nalpha\nbeta",
      compacted: true,
      charsSaved: 3,
      duplicateLinesRemoved: 0,
      truncated: false,
    });
  });
});
