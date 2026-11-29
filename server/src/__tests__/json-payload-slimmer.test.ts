import { describe, expect, it } from "vitest";
import { slimJsonPayload } from "../services/json-payload-slimmer.js";

describe("slimJsonPayload", () => {
  it("recursively clones input without mutating it", () => {
    const input = {
      nested: {
        text: "abcdefghijklmnopqrstuvwxyz",
        list: [1, 2, 3],
      },
      untouched: true,
    };
    const snapshot = JSON.stringify(input);

    const result = slimJsonPayload(input, { maxStringChars: 8, maxArrayItems: 2 });

    expect(JSON.stringify(input)).toBe(snapshot);
    expect(result.value).not.toBe(input);
    const output = result.value as { nested: { list: unknown[] } };
    expect(output.nested).not.toBe(input.nested);
    expect(output.nested.list).not.toBe(input.nested.list);
  });

  it("truncates long strings with an ellipsis", () => {
    const result = slimJsonPayload(
      {
        long: "abcdefghijklmnopqrstuvwxyz",
        exactLimit: "12345678",
      },
      { maxStringChars: 8 },
    );

    expect(result.value).toEqual({
      long: "abcde...",
      exactLimit: "12345678",
    });
    expect(result.truncatedStrings).toBe(1);
  });

  it("caps arrays with a trailing extra-items sentinel", () => {
    const result = slimJsonPayload(
      { items: ["first", "second", "third", "fourth"] },
      { maxArrayItems: 2 },
    );

    expect(result.value).toEqual({
      items: ["first", "second", "...[+2 more items]"],
    });
    expect(result.truncatedArrays).toBe(1);
  });

  it("prunes object and array nodes nested deeper than maxDepth", () => {
    const input = {
      level1: {
        level2: {
          level3: {
            level4: true,
          },
        },
      },
      list: [[["deep"]]],
    };

    const result = slimJsonPayload(input, { maxDepth: 2 });

    expect(result.value).toEqual({
      level1: {
        level2: {
          level3: "[max-depth-pruned]",
        },
      },
      list: [["[max-depth-pruned]"]],
    });
    expect(result.prunedDepthNodes).toBe(2);
  });

  it("omits null and undefined object properties when dropNullish is true", () => {
    const result = slimJsonPayload(
      {
        keepFalse: false,
        keepZero: 0,
        nullValue: null,
        undefinedValue: undefined,
        nested: {
          dropMe: null,
          keepMe: "yes",
        },
      },
      { dropNullish: true },
    );

    expect(result.value).toEqual({
      keepFalse: false,
      keepZero: 0,
      nested: {
        keepMe: "yes",
      },
    });
    expect(result.droppedKeys).toBe(3);
  });

  it("reports accurate stats across truncation, pruning, and key dropping", () => {
    const result = slimJsonPayload(
      {
        first: "x".repeat(20),
        second: ["123456789", "short", "123456789", "extra"],
        nested: {
          inner: {
            tooDeep: {
              ignored: "123456789",
              list: [1, 2, 3],
            },
          },
        },
        empty: null,
        missing: undefined,
      },
      {
        maxStringChars: 8,
        maxArrayItems: 2,
        maxDepth: 2,
        dropNullish: true,
      },
    );

    expect(result.value).toEqual({
      first: "xxxxx...",
      second: ["12345...", "short", "...[+2 more items]"],
      nested: {
        inner: {
          tooDeep: "[max-depth-pruned]",
        },
      },
    });
    expect(result).toMatchObject({
      truncatedStrings: 2,
      truncatedArrays: 1,
      prunedDepthNodes: 1,
      droppedKeys: 2,
    });
  });

  it("passes primitive values through unchanged", () => {
    expect(slimJsonPayload(null).value).toBeNull();
    expect(slimJsonPayload(false).value).toBe(false);
    expect(slimJsonPayload(42.5).value).toBe(42.5);
  });

  it("enforces option minimums for string and array limits", () => {
    const result = slimJsonPayload(
      {
        text: "abcdef",
        items: [1, 2, 3],
      },
      { maxStringChars: 1, maxArrayItems: 0 },
    );

    expect(result.value).toEqual({
      text: "a...",
      items: [1, "...[+2 more items]"],
    });
  });
});
