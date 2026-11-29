import { describe, expect, it } from "vitest";
import { truncateToolCallArgs } from "../services/tool-call-arg-truncator.js";

describe("truncateToolCallArgs", () => {
  it("passes a short payload through as an unchanged clone", () => {
    const input = {
      prompt: "short request",
      count: 2,
      flags: [true, false],
      nested: { optional: null },
    };

    const result = truncateToolCallArgs(input);

    expect(result.value).toEqual(input);
    expect(result.value).not.toBe(input);
    expect(result.truncatedFields).toBe(0);
    expect(result.truncatedArrays).toBe(0);
    expect(result.charsSaved).toBe(0);
  });

  it("truncates long strings with the suffix and reports exact charsSaved", () => {
    const result = truncateToolCallArgs(
      { text: "abcdefghijklmnopqrstuvwxyz" },
      { maxStringChars: 20 },
    );

    expect(result).toEqual({
      value: { text: "abcdef...[truncated]" },
      truncatedFields: 1,
      truncatedArrays: 0,
      charsSaved: 6,
    });
  });

  it("hard slices long strings when the suffix does not fit in maxStringChars", () => {
    const result = truncateToolCallArgs("abcdef", { maxStringChars: 4 });

    expect(result.value).toBe("abcd");
    expect(result.truncatedFields).toBe(1);
    expect(result.charsSaved).toBe(2);
  });

  it("truncates arrays to retained items plus a +N summary item", () => {
    const result = truncateToolCallArgs(
      { items: [1, 2, 3, 4] },
      { maxArrayItems: 2 },
    );

    expect(result).toEqual({
      value: { items: [1, 2, "...(+2 more items)"] },
      truncatedFields: 0,
      truncatedArrays: 1,
      charsSaved: 0,
    });
  });

  it("uses only the summary item when maxArrayItems sanitizes to zero", () => {
    const result = truncateToolCallArgs([1, 2, 3], { maxArrayItems: -2 });

    expect(result.value).toEqual(["...(+3 more items)"]);
    expect(result.truncatedArrays).toBe(1);
  });

  it("caps nested objects and arrays beyond maxDepth", () => {
    const input = {
      level1: {
        level2: {
          level3: { value: "deep" },
        },
      },
    };

    const result = truncateToolCallArgs(input, { maxDepth: 2 });

    expect(result.value).toEqual({
      level1: {
        level2: "[max-depth]",
      },
    });
    expect(result.truncatedFields).toBe(1);
  });

  it("replaces circular object references without recursing forever", () => {
    const input: { name: string; self?: unknown } = { name: "root" };
    input.self = input;

    const result = truncateToolCallArgs(input);

    expect(result.value).toEqual({
      name: "root",
      self: "[circular]",
    });
  });

  it("passes primitives, null, and undefined through untouched", () => {
    const cases: unknown[] = [0, 42.5, Number.NaN, false, true, null, undefined];

    for (const value of cases) {
      const result = truncateToolCallArgs(value);
      expect(result.value).toBe(value);
      expect(result.truncatedFields).toBe(0);
      expect(result.truncatedArrays).toBe(0);
      expect(result.charsSaved).toBe(0);
    }
  });

  it("sanitizes negative and NaN options before applying limits", () => {
    const result = truncateToolCallArgs(
      {
        text: "abc",
        items: [1, 2, 3],
        nested: { child: { leaf: "ok" } },
      },
      {
        maxStringChars: -1,
        maxArrayItems: Number.NaN,
        maxDepth: Number.NaN,
      },
    );

    expect(result.value).toEqual({
      text: "",
      items: [1, 2, 3],
      nested: { child: { leaf: "" } },
    });
    expect(result.truncatedFields).toBe(2);
    expect(result.truncatedArrays).toBe(0);
    expect(result.charsSaved).toBe(5);
  });
});
