import { describe, expect, it } from "vitest";
import { bindPromptVariables } from "../services/prompt-variable-binder.js";

describe("bindPromptVariables", () => {
  it("interpolates values and accepts whitespace inside braces", () => {
    const result = bindPromptVariables(
      "Hello {{ name }}, count={{count}}, active={{ active }}, path={{  nested.key_name-1  }}",
      {
        name: "papercompany",
        count: 3,
        active: true,
        "nested.key_name-1": "ok",
      },
    );

    expect(result).toEqual({
      rendered: "Hello papercompany, count=3, active=true, path=ok",
      boundKeys: ["name", "count", "active", "nested.key_name-1"],
      missingKeys: [],
      truncatedKeys: [],
    });
  });

  it("replaces placeholders in a single pass without recursive interpolation", () => {
    const result = bindPromptVariables("outer={{outer}}", {
      outer: "{{other}}",
      other: "must not be inserted",
    });

    expect(result.rendered).toBe("outer={{other}}");
    expect(result.boundKeys).toEqual(["outer"]);
    expect(result.missingKeys).toEqual([]);
  });

  it("keeps missing placeholders verbatim by default and with the keep policy", () => {
    const template = "a={{missing}} b={{ absent }} c={{nullValue}} d={{undefinedValue}}";
    const variables = {
      nullValue: null,
      undefinedValue: undefined,
    };
    const expected = {
      rendered: template,
      boundKeys: [],
      missingKeys: ["missing", "absent", "nullValue", "undefinedValue"],
      truncatedKeys: [],
    };

    expect(bindPromptVariables(template, variables)).toEqual(expected);
    expect(bindPromptVariables(template, variables, { missingPolicy: "keep" })).toEqual(expected);
  });

  it("replaces missing placeholders with an empty string when missingPolicy is empty", () => {
    const result = bindPromptVariables(
      "a={{missing}}|b={{ absent }}|c={{nullValue}}",
      { nullValue: null },
      { missingPolicy: "empty" },
    );

    expect(result).toEqual({
      rendered: "a=|b=|c=",
      boundKeys: [],
      missingKeys: ["missing", "absent", "nullValue"],
      truncatedKeys: [],
    });
  });

  it("throws the missing key error when missingPolicy is error", () => {
    expect(() => bindPromptVariables(
      "before={{missing}}",
      {},
      { missingPolicy: "error" },
    )).toThrowError("Missing prompt variable: missing");
  });

  it("does not throw for present null-like string values or falsy primitive values", () => {
    const result = bindPromptVariables(
      "empty={{empty}} zero={{zero}} no={{no}}",
      { empty: "", zero: 0, no: false },
      { missingPolicy: "error" },
    );

    expect(result.rendered).toBe("empty= zero=0 no=false");
    expect(result.boundKeys).toEqual(["empty", "zero", "no"]);
    expect(result.missingKeys).toEqual([]);
  });

  it("truncates values longer than maxValueChars and records truncatedKeys", () => {
    const result = bindPromptVariables(
      "long={{long}} exact={{exact}} short={{short}}",
      {
        long: "abcdefghij",
        exact: "12345678",
        short: "1234567",
      },
      { maxValueChars: 8 },
    );

    expect(result).toEqual({
      rendered: "long=abcde... exact=12345678 short=1234567",
      boundKeys: ["long", "exact", "short"],
      missingKeys: [],
      truncatedKeys: ["long"],
    });
  });

  it("does not truncate when maxValueChars is three or less", () => {
    const result = bindPromptVariables("value={{value}}", { value: "abcdef" }, { maxValueChars: 3 });

    expect(result.rendered).toBe("value=abcdef");
    expect(result.truncatedKeys).toEqual([]);
  });

  it("deduplicates boundKeys, missingKeys, and truncatedKeys in first-seen order", () => {
    const result = bindPromptVariables(
      "{{first}} {{missingOne}} {{first}} {{second}} {{missingTwo}} {{missingOne}} {{second}} {{missingTwo}}",
      {
        first: "abcdefghij",
        second: "klmnopqrst",
      },
      { maxValueChars: 7 },
    );

    expect(result.rendered).toBe(
      "abcd... {{missingOne}} abcd... klmn... {{missingTwo}} {{missingOne}} klmn... {{missingTwo}}",
    );
    expect(result.boundKeys).toEqual(["first", "second"]);
    expect(result.missingKeys).toEqual(["missingOne", "missingTwo"]);
    expect(result.truncatedKeys).toEqual(["first", "second"]);
  });

  it("ignores inherited object properties when deciding whether a key is present", () => {
    const result = bindPromptVariables("constructor={{constructor}}", {});

    expect(result.rendered).toBe("constructor={{constructor}}");
    expect(result.boundKeys).toEqual([]);
    expect(result.missingKeys).toEqual(["constructor"]);
  });
});
