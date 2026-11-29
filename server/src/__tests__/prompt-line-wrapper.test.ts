import { describe, expect, it } from "vitest";

import { compactPromptWhitespace } from "../services/prompt-line-wrapper.js";

describe("compactPromptWhitespace", () => {
  it("handles an empty string without inventing lines", () => {
    expect(compactPromptWhitespace("")).toEqual({
      text: "",
      originalLines: 0,
      finalLines: 0,
      truncatedLines: 0,
      savedChars: 0,
    });
  });

  it("normalizes CRLF and CR line endings to LF", () => {
    const result = compactPromptWhitespace("alpha\r\nbeta\rgamma");

    expect(result.text).toBe("alpha\nbeta\ngamma");
    expect(result.originalLines).toBe(3);
    expect(result.finalLines).toBe(3);
    expect(result.truncatedLines).toBe(0);
    expect(result.savedChars).toBe(1);
  });

  it("trims trailing spaces and tabs by default without removing leading whitespace", () => {
    const raw = "alpha  \nbeta\t\t\n  gamma\t";
    const result = compactPromptWhitespace(raw);

    expect(result.text).toBe("alpha\nbeta\n  gamma");
    expect(result.savedChars).toBe(5);
  });

  it("preserves trailing spaces and tabs when trimming is disabled", () => {
    const raw = "alpha  \nbeta\t\t";
    const result = compactPromptWhitespace(raw, { trimTrailingSpaces: false });

    expect(result.text).toBe(raw);
    expect(result.savedChars).toBe(0);
  });

  it("collapses multiple blank lines to one blank line by default", () => {
    const raw = ["alpha", "", "", "beta"].join("\n");
    const result = compactPromptWhitespace(raw);

    expect(result.text).toBe("alpha\n\nbeta");
    expect(result.originalLines).toBe(4);
    expect(result.finalLines).toBe(3);
  });

  it("treats whitespace-only lines as blank lines", () => {
    const raw = ["alpha", "   ", "\t", "beta"].join("\n");
    const result = compactPromptWhitespace(raw);

    expect(result.text).toBe("alpha\n\nbeta");
    expect(result.finalLines).toBe(3);
  });

  it("collapses multiple blank lines to zero blank lines when configured", () => {
    const raw = ["alpha", "", "", "beta"].join("\n");
    const result = compactPromptWhitespace(raw, { maxConsecutiveBlankLines: 0 });

    expect(result.text).toBe("alpha\nbeta");
    expect(result.originalLines).toBe(4);
    expect(result.finalLines).toBe(2);
  });

  it("clamps a negative blank-line allowance to zero", () => {
    const raw = ["alpha", "", "beta"].join("\n");
    const result = compactPromptWhitespace(raw, { maxConsecutiveBlankLines: -2 });

    expect(result.text).toBe("alpha\nbeta");
    expect(result.finalLines).toBe(2);
  });

  it("keeps only the first maxLines lines and reports truncatedLines", () => {
    const raw = ["one", "", "", "two", "three", "four"].join("\n");
    const result = compactPromptWhitespace(raw, { maxLines: 3 });

    expect(result.text).toBe("one\n\ntwo");
    expect(result.originalLines).toBe(6);
    expect(result.finalLines).toBe(3);
    expect(result.truncatedLines).toBe(2);
  });

  it("supports maxLines zero", () => {
    const result = compactPromptWhitespace("one\ntwo", { maxLines: 0 });

    expect(result.text).toBe("");
    expect(result.originalLines).toBe(2);
    expect(result.finalLines).toBe(0);
    expect(result.truncatedLines).toBe(2);
  });

  it("ignores negative maxLines values", () => {
    const result = compactPromptWhitespace("one\ntwo", { maxLines: -1 });

    expect(result.text).toBe("one\ntwo");
    expect(result.finalLines).toBe(2);
    expect(result.truncatedLines).toBe(0);
  });

  it("accurately reports savedChars from normalization, trimming, and blank-line collapse", () => {
    const raw = "alpha  \r\n\r\n\r\nbeta\t";
    const result = compactPromptWhitespace(raw);

    expect(result.text).toBe("alpha\n\nbeta");
    expect(raw).toHaveLength(18);
    expect(result.text).toHaveLength(11);
    expect(result.savedChars).toBe(7);
  });
});
