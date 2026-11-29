import { describe, expect, it } from "vitest";
import { trimMarkdownBySections } from "../services/markdown-section-trimmer.js";

describe("trimMarkdownBySections", () => {
  it("passes markdown through unchanged when it fits within maxChars", () => {
    const input = "# Alpha\nfirst\n\n## Beta\nsecond\n";

    const result = trimMarkdownBySections(input, { maxChars: input.length + 10 });

    expect(result).toEqual({
      markdown: input,
      keptHeadings: ["Alpha", "Beta"],
      omittedHeadings: [],
      originalChars: input.length,
      finalChars: input.length,
      truncated: false,
    });
  });

  it("normalizes CRLF line endings before measuring and emitting markdown", () => {
    const normalized = "# Alpha\nbody\n";

    const result = trimMarkdownBySections("# Alpha\r\nbody\r\n", { maxChars: 100 });

    expect(result.markdown).toBe(normalized);
    expect(result.originalChars).toBe(normalized.length);
    expect(result.finalChars).toBe(normalized.length);
    expect(result.truncated).toBe(false);
  });

  it("returns empty markdown and omits every heading when maxChars is zero", () => {
    const result = trimMarkdownBySections("# Alpha\nbody\n## Beta\nmore\n", { maxChars: 0 });

    expect(result).toEqual({
      markdown: "",
      keptHeadings: [],
      omittedHeadings: ["Alpha", "Beta"],
      originalChars: 26,
      finalChars: 0,
      truncated: true,
    });
  });

  it("drops low-priority sections while keeping kept sections in document order", () => {
    const markdown = `# Intro\nshort\n# Bulky\n${"x".repeat(80)}\n# Notes\nsmall\n`;

    const result = trimMarkdownBySections(markdown, { maxChars: 28 });

    expect(result.markdown).toBe("# Intro\nshort\n# Notes\nsmall\n");
    expect(result.keptHeadings).toEqual(["Intro", "Notes"]);
    expect(result.omittedHeadings).toEqual(["Bulky"]);
    expect(result.finalChars).toBe(28);
    expect(result.truncated).toBe(true);
  });

  it("rescues sections matching priorityHeadingKeywords before lower-priority sections", () => {
    const markdown = "# Low One\nabc\n# Low Two\ndef\n# Critical\nfix\n";

    const result = trimMarkdownBySections(markdown, {
      maxChars: 29,
      priorityHeadingKeywords: ["crit"],
    });

    expect(result.markdown).toBe("# Low One\nabc\n# Critical\nfix\n");
    expect(result.keptHeadings).toEqual(["Low One", "Critical"]);
    expect(result.omittedHeadings).toEqual(["Low Two"]);
    expect(result.finalChars).toBe(29);
  });

  it("truncates a single oversized priority section with the truncation marker", () => {
    const markdown = `# Critical\nabcdefghijklmnopqrstuvwxyz\n# Other\nomit\n`;

    const result = trimMarkdownBySections(markdown, {
      maxChars: 30,
      priorityHeadingKeywords: ["critical"],
    });

    expect(result.markdown).toBe("# Critical\nabcd\n...[truncated]");
    expect(result.markdown.endsWith("\n...[truncated]")).toBe(true);
    expect(result.keptHeadings).toEqual(["Critical"]);
    expect(result.omittedHeadings).toEqual(["Other"]);
    expect(result.finalChars).toBe(30);
    expect(result.truncated).toBe(true);
  });

  it("appends omitted heading placeholders when preserveHeadings is true and they fit", () => {
    const markdown = `# Low One\nabc\n# Bulky\n${"x".repeat(80)}\n# Critical\nfix\n`;

    const result = trimMarkdownBySections(markdown, {
      maxChars: 50,
      priorityHeadingKeywords: ["critical"],
      preserveHeadings: true,
    });

    expect(result.markdown).toBe("# Low One\nabc\n# Critical\nfix\n- Bulky (omitted)");
    expect(result.keptHeadings).toEqual(["Low One", "Critical"]);
    expect(result.omittedHeadings).toEqual(["Bulky"]);
    expect(result.originalChars).toBe(118);
    expect(result.finalChars).toBe(46);
    expect(result.truncated).toBe(true);
  });
});
