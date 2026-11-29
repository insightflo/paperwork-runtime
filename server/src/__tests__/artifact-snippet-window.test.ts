import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_LINES,
  DEFAULT_MAX_SNIPPET_CHARS,
  extractFocusedArtifactSnippet,
} from "../services/artifact-snippet-window.js";

function numberedContent(lineCount: number): string {
  return Array.from({ length: lineCount }, (_, index) => `line ${index + 1}`).join("\n");
}

describe("extractFocusedArtifactSnippet", () => {
  it("extracts a single focus line with the default context window", () => {
    expect(DEFAULT_CONTEXT_LINES).toBe(4);
    expect(DEFAULT_MAX_SNIPPET_CHARS).toBe(3000);

    const result = extractFocusedArtifactSnippet(numberedContent(20), [10]);

    expect(result).toEqual({
      snippet: [
        "L6: line 6",
        "L7: line 7",
        "L8: line 8",
        "L9: line 9",
        "L10: line 10",
        "L11: line 11",
        "L12: line 12",
        "L13: line 13",
        "L14: line 14",
      ].join("\n"),
      includedRanges: [{ startLine: 6, endLine: 14 }],
      totalLines: 20,
      truncated: false,
    });
  });

  it("merges overlapping and adjacent ranges in ascending order", () => {
    const result = extractFocusedArtifactSnippet(numberedContent(40), [15, 8, 30, 10], {
      contextLines: 2,
    });

    expect(result.includedRanges).toEqual([
      { startLine: 6, endLine: 17 },
      { startLine: 28, endLine: 32 },
    ]);
    expect(result.snippet).toContain("L6: line 6\n");
    expect(result.snippet).toContain("\n---\nL28: line 28");
    expect(result.snippet.indexOf("L6: line 6")).toBeLessThan(result.snippet.indexOf("L28: line 28"));
    expect(result.truncated).toBe(false);
  });

  it("falls back to the first twenty lines when every focus line is out of range", () => {
    const result = extractFocusedArtifactSnippet(numberedContent(30), [0, 31, -1, Number.NaN], {
      contextLines: 2,
    });

    expect(result.includedRanges).toEqual([{ startLine: 1, endLine: 20 }]);
    expect(result.snippet).toBe(
      Array.from({ length: 20 }, (_, index) => `L${index + 1}: line ${index + 1}`).join("\n"),
    );
    expect(result.totalLines).toBe(30);
    expect(result.truncated).toBe(false);
  });

  it("clamps the rendered snippet to maxChars, appends a marker, and clamps included ranges", () => {
    const result = extractFocusedArtifactSnippet(numberedContent(10), [5], {
      contextLines: 2,
      maxChars: 20,
    });
    const untruncated = extractFocusedArtifactSnippet(numberedContent(10), [5], { contextLines: 2 });

    expect(result.snippet).toBe(`${untruncated.snippet.slice(0, 5)}\n...[truncated]`);
    expect(result.snippet).toHaveLength(20);
    expect(result.includedRanges).toEqual([{ startLine: 3, endLine: 3 }]);
    expect(result.truncated).toBe(true);
  });

  it("omits the truncation marker when it cannot fit within maxChars", () => {
    const result = extractFocusedArtifactSnippet(numberedContent(10), [5], {
      contextLines: 2,
      maxChars: 10,
    });
    const untruncated = extractFocusedArtifactSnippet(numberedContent(10), [5], { contextLines: 2 });

    expect(result.snippet).toBe(untruncated.snippet.slice(0, 10));
    expect(result.snippet).not.toContain("[truncated]");
    expect(result.includedRanges).toEqual([{ startLine: 3, endLine: 3 }]);
    expect(result.truncated).toBe(true);
  });

  it("drops ranges that do not fit and clamps the partially visible range", () => {
    const result = extractFocusedArtifactSnippet(numberedContent(30), [5, 20], {
      contextLines: 1,
      maxChars: 55,
    });

    expect(result.snippet).toHaveLength(55);
    expect(result.snippet.endsWith("\n...[truncated]")).toBe(true);
    expect(result.includedRanges).toEqual([
      { startLine: 4, endLine: 6 },
      { startLine: 19, endLine: 19 },
    ]);
    expect(result.truncated).toBe(true);
  });

  it("returns an empty result for empty content", () => {
    const result = extractFocusedArtifactSnippet("", [1, 10]);

    expect(result).toEqual({
      snippet: "",
      includedRanges: [],
      totalLines: 0,
      truncated: false,
    });
  });
});
