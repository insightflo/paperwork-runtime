import { describe, expect, it } from "vitest";
import { inlineBoundedPromptTemplate } from "../services/prompt-template-var-inliner.js";

describe("inlineBoundedPromptTemplate", () => {
  it("substitutes present variables and accepts whitespace inside placeholders", () => {
    const result = inlineBoundedPromptTemplate(
      "Hello {{ name }}, project={{  project.name  }}; id={{task-id_1}}",
      {
        name: "Ada",
        "project.name": "Paperclip",
        "task-id_1": "w119",
      },
    );

    expect(result).toEqual({
      text: "Hello Ada, project=Paperclip; id=w119",
      substitutedKeys: ["name", "project.name", "task-id_1"],
      missingKeys: [],
      truncatedKeys: [],
      charsSavedByTruncation: 0,
    });
  });

  it("substitutes in a single pass without re-expanding placeholders inside values", () => {
    const result = inlineBoundedPromptTemplate(
      "outer={{outer}} inner={{other}}",
      {
        outer: "{{other}}",
        other: "expanded",
      },
    );

    expect(result.text).toBe("outer={{other}} inner=expanded");
    expect(result.substitutedKeys).toEqual(["outer", "other"]);
    expect(result.missingKeys).toEqual([]);
  });

  it("truncates values to maxVarChars with the truncation suffix and tracks saved characters", () => {
    const result = inlineBoundedPromptTemplate(
      "data={{long}}",
      { long: "abcdefghijklmnopqrstuvwxyz" },
      { maxVarChars: 20 },
    );

    expect(result).toEqual({
      text: "data=abcdef...[truncated]",
      substitutedKeys: ["long"],
      missingKeys: [],
      truncatedKeys: ["long"],
      charsSavedByTruncation: 6,
    });
    expect(result.text).toHaveLength("data=".length + 20);
  });

  it("hard slices without the suffix when maxVarChars is below the suffix length", () => {
    const result = inlineBoundedPromptTemplate(
      "data={{long}}",
      { long: "abcdefghij" },
      { maxVarChars: 5 },
    );

    expect(result).toEqual({
      text: "data=abcde",
      substitutedKeys: ["long"],
      missingKeys: [],
      truncatedKeys: ["long"],
      charsSavedByTruncation: 5,
    });
  });

  it("counts truncation savings for each occurrence while deduplicating truncated keys", () => {
    const result = inlineBoundedPromptTemplate(
      "{{long}}|{{long}}",
      { long: "abcdefghijklmnopqrst" },
      { maxVarChars: 14 },
    );

    expect(result.text).toBe("...[truncated]|...[truncated]");
    expect(result.truncatedKeys).toEqual(["long"]);
    expect(result.charsSavedByTruncation).toBe(12);
  });

  it("preserves missing tokens verbatim by default and records them in first-seen order", () => {
    const template = "a={{missing}} b={{ absent }} c={{undefinedValue}}";
    const result = inlineBoundedPromptTemplate(template, { undefinedValue: undefined });

    expect(result).toEqual({
      text: template,
      substitutedKeys: [],
      missingKeys: ["missing", "absent", "undefinedValue"],
      truncatedKeys: [],
      charsSavedByTruncation: 0,
    });
  });

  it("uses missingPlaceholder when explicitly defined even while preserveMissingToken defaults to true", () => {
    const result = inlineBoundedPromptTemplate(
      "a={{missing}} b={{ absent }}",
      {},
      { missingPlaceholder: "<missing>" },
    );

    expect(result.text).toBe("a=<missing> b=<missing>");
    expect(result.missingKeys).toEqual(["missing", "absent"]);
  });

  it("drops missing tokens when preserveMissingToken is false and no placeholder is defined", () => {
    const result = inlineBoundedPromptTemplate(
      "a={{missing}} b={{ absent }}",
      {},
      { preserveMissingToken: false },
    );

    expect(result.text).toBe("a= b=");
    expect(result.missingKeys).toEqual(["missing", "absent"]);
  });

  it("deduplicates substituted and missing keys in first-seen order", () => {
    const result = inlineBoundedPromptTemplate(
      "{{first}} {{missingOne}} {{first}} {{second}} {{missingTwo}} {{missingOne}} {{second}}",
      {
        first: "1",
        second: "2",
      },
    );

    expect(result.text).toBe("1 {{missingOne}} 1 2 {{missingTwo}} {{missingOne}} 2");
    expect(result.substitutedKeys).toEqual(["first", "second"]);
    expect(result.missingKeys).toEqual(["missingOne", "missingTwo"]);
  });

  it("sanitizes non-finite and negative maxVarChars values to the default", () => {
    for (const maxVarChars of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      const result = inlineBoundedPromptTemplate(
        "value={{value}}",
        { value: "abcdefghij" },
        { maxVarChars },
      );

      expect(result.text).toBe("value=abcdefghij");
      expect(result.truncatedKeys).toEqual([]);
      expect(result.charsSavedByTruncation).toBe(0);
    }
  });
});
