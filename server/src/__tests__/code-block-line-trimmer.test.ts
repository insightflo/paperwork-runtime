import { describe, expect, it } from "vitest";
import { trimFencedCodeBlocks } from "../services/code-block-line-trimmer.js";

function numberedLines(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`);
}

function joined(lines: readonly string[]): string {
  return lines.join("\n");
}

describe("trimFencedCodeBlocks", () => {
  it("leaves a short code block untouched", () => {
    const input = joined([
      "before",
      "```ts",
      "const one = 1;",
      "const two = 2;",
      "```",
      "after",
    ]);

    expect(trimFencedCodeBlocks(input)).toEqual({
      text: input,
      blocksScanned: 1,
      blocksTrimmed: 0,
      linesOmitted: 0,
      charsSaved: 0,
    });
  });

  it("trims a long backtick code block with the omitted line count", () => {
    const body = numberedLines("line", 10);
    const input = joined(["```typescript", ...body, "```"]);
    const expected = joined([
      "```typescript",
      "line-1",
      "line-2",
      "line-3",
      "// ... (5 lines omitted)",
      "line-9",
      "line-10",
      "```",
    ]);

    const result = trimFencedCodeBlocks(input, {
      maxLinesPerBlock: 8,
      headLines: 3,
      tailLines: 2,
    });

    expect(result.text).toBe(expected);
    expect(result.blocksScanned).toBe(1);
    expect(result.blocksTrimmed).toBe(1);
    expect(result.linesOmitted).toBe(5);
    expect(result.charsSaved).toBe(input.length - expected.length);
  });

  it("supports tilde fences and closing fences longer than the opening fence", () => {
    const body = numberedLines("tilde", 6);
    const input = joined(["~~~python", ...body, "~~~~"]);
    const expected = joined([
      "~~~python",
      "tilde-1",
      "tilde-2",
      "// ... (3 lines omitted)",
      "tilde-6",
      "~~~~",
    ]);

    const result = trimFencedCodeBlocks(input, {
      maxLinesPerBlock: 4,
      headLines: 2,
      tailLines: 1,
    });

    expect(result.text).toBe(expected);
    expect(result.blocksScanned).toBe(1);
    expect(result.blocksTrimmed).toBe(1);
    expect(result.linesOmitted).toBe(3);
  });

  it("trims each long block independently in a document with multiple blocks", () => {
    const firstBody = numberedLines("first", 6);
    const secondBody = numberedLines("second", 7);
    const input = joined([
      "intro",
      "```ts",
      ...firstBody,
      "```",
      "between",
      "```js",
      ...secondBody,
      "```",
      "outro",
    ]);
    const expected = joined([
      "intro",
      "```ts",
      "first-1",
      "first-2",
      "// ... (3 lines omitted)",
      "first-6",
      "```",
      "between",
      "```js",
      "second-1",
      "second-2",
      "// ... (4 lines omitted)",
      "second-7",
      "```",
      "outro",
    ]);

    const result = trimFencedCodeBlocks(input, {
      maxLinesPerBlock: 4,
      headLines: 2,
      tailLines: 1,
    });

    expect(result.text).toBe(expected);
    expect(result.blocksScanned).toBe(2);
    expect(result.blocksTrimmed).toBe(2);
    expect(result.linesOmitted).toBe(7);
  });

  it("leaves an unclosed fence untouched", () => {
    const input = joined([
      "before",
      "```ts",
      ...numberedLines("unclosed", 12),
    ]);

    const result = trimFencedCodeBlocks(input, {
      maxLinesPerBlock: 4,
      headLines: 2,
      tailLines: 1,
    });

    expect(result).toEqual({
      text: input,
      blocksScanned: 1,
      blocksTrimmed: 0,
      linesOmitted: 0,
      charsSaved: 0,
    });
  });

  it("normalizes CRLF line endings before scanning", () => {
    const logicalLines = [
      "before",
      "```ts",
      "const one = 1;",
      "```",
      "after",
    ];
    const input = `${logicalLines.join("\r\n")}\r\n`;
    const expected = `${logicalLines.join("\n")}\n`;

    const result = trimFencedCodeBlocks(input);

    expect(result.text).toBe(expected);
    expect(result.text).not.toContain("\r");
    expect(result.blocksScanned).toBe(1);
    expect(result.blocksTrimmed).toBe(0);
    expect(result.charsSaved).toBe(input.length - expected.length);
  });

  it("uses singular for one omitted line and plural for multiple omitted lines", () => {
    const singularInput = joined(["```", ...numberedLines("singular", 5), "```"]);
    const singularResult = trimFencedCodeBlocks(singularInput, {
      maxLinesPerBlock: 4,
      headLines: 2,
      tailLines: 2,
    });

    expect(singularResult.text).toBe(joined([
      "```",
      "singular-1",
      "singular-2",
      "// ... (1 line omitted)",
      "singular-4",
      "singular-5",
      "```",
    ]));
    expect(singularResult.linesOmitted).toBe(1);

    const pluralInput = joined(["```", ...numberedLines("plural", 6), "```"]);
    const pluralResult = trimFencedCodeBlocks(pluralInput, {
      maxLinesPerBlock: 4,
      headLines: 2,
      tailLines: 2,
    });

    expect(pluralResult.text).toContain("// ... (2 lines omitted)");
    expect(pluralResult.linesOmitted).toBe(2);
  });

  it("does not close a block on a shorter or different fence marker", () => {
    const input = joined([
      "````ts",
      ...numberedLines("line", 5),
      "```",
      "~~~",
      "````",
    ]);
    const expected = joined([
      "````ts",
      "line-1",
      "line-2",
      "// ... (4 lines omitted)",
      "~~~",
      "````",
    ]);

    const result = trimFencedCodeBlocks(input, {
      maxLinesPerBlock: 4,
      headLines: 2,
      tailLines: 1,
    });

    expect(result.text).toBe(expected);
    expect(result.blocksScanned).toBe(1);
    expect(result.linesOmitted).toBe(4);
  });
});
