import { describe, expect, it } from "vitest";
import { extractBuildLogErrors } from "../services/build-log-error-extractor.js";

describe("extractBuildLogErrors", () => {
  it("handles an empty log", () => {
    expect(extractBuildLogErrors("")).toEqual({
      text: "",
      errorLineCount: 0,
      warningLineCount: 0,
      droppedInfoLines: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("extracts TypeScript errors with following context while dropping info lines", () => {
    const result = extractBuildLogErrors([
      "Compiling workspace packages",
      "transforming src/index.ts",
      "src/index.ts:10:5 - error TS2322: Type 'string' is not assignable to type 'number'.",
      "10   const count: number = input;",
      "     ~~~~~",
      "transforming src/other.ts",
      "done",
    ].join("\n"));

    expect(result.text).toBe([
      "src/index.ts:10:5 - error TS2322: Type 'string' is not assignable to type 'number'.",
      "10   const count: number = input;",
      "     ~~~~~",
    ].join("\n"));
    expect(result.errorLineCount).toBe(1);
    expect(result.warningLineCount).toBe(0);
    expect(result.droppedInfoLines).toBe(4);
    expect(result.truncated).toBe(false);
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("extracts Rust error lines and respects the configured context size", () => {
    const result = extractBuildLogErrors([
      "cargo check",
      "error[E0308]: mismatched types",
      "  --> src/main.rs:4:18",
      "   |",
      "4 |     let x: u32 = \"nope\";",
      "  |                  ^^^^^^ expected `u32`, found `&str`",
      "compilation ended",
    ].join("\n"), { contextAfterError: 3 });

    expect(result.text).toBe([
      "error[E0308]: mismatched types",
      "  --> src/main.rs:4:18",
      "   |",
      "4 |     let x: u32 = \"nope\";",
    ].join("\n"));
    expect(result.errorLineCount).toBe(1);
    expect(result.droppedInfoLines).toBe(3);
  });

  it("counts warnings and keeps them only when they fall inside error context", () => {
    const result = extractBuildLogErrors([
      "warning: unused variable before the failure",
      "error TS2322: Type 'string' is not assignable to type 'number'.",
      "warning: assignment is still suspicious",
      "stack detail",
      "warning: outside the context window",
      "WARN final warning",
    ].join("\n"), { contextAfterError: 2 });

    expect(result.text).toBe([
      "error TS2322: Type 'string' is not assignable to type 'number'.",
      "warning: assignment is still suspicious",
      "stack detail",
    ].join("\n"));
    expect(result.errorLineCount).toBe(1);
    expect(result.warningLineCount).toBe(4);
    expect(result.droppedInfoLines).toBe(3);
  });

  it("falls back to the last twenty non-empty lines when no error is present", () => {
    const input = Array.from({ length: 25 }, (_value, index) => `build line ${index + 1}`).join("\n");
    const result = extractBuildLogErrors(input);

    expect(result.text).toBe(
      Array.from({ length: 20 }, (_value, index) => `build line ${index + 6}`).join("\n"),
    );
    expect(result.errorLineCount).toBe(0);
    expect(result.warningLineCount).toBe(0);
    expect(result.droppedInfoLines).toBe(5);
    expect(result.truncated).toBe(false);
  });

  it("uses maxLines as the fallback tail cap when it is below twenty", () => {
    const result = extractBuildLogErrors(
      ["one", "two", "three", "four", "five"].join("\n"),
      { maxLines: 2 },
    );

    expect(result.text).toBe(["four", "five"].join("\n"));
    expect(result.droppedInfoLines).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it("truncates extracted lines to maxLines and appends the omitted-line count", () => {
    const result = extractBuildLogErrors([
      "error TS2322: first failure",
      "context one",
      "context two",
      "error TS2322: second failure",
      "second context one",
      "second context two",
    ].join("\n"), { maxLines: 4 });

    expect(result.text).toBe([
      "error TS2322: first failure",
      "context one",
      "context two",
      "error TS2322: second failure",
      "... (2 more lines omitted)",
    ].join("\n"));
    expect(result.errorLineCount).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it("normalizes CRLF line endings before extraction", () => {
    const rawLog = "Compiling\r\nerror TS2322: broken\r\ncontext line\r\nprogress complete";
    const result = extractBuildLogErrors(rawLog);

    expect(result.text).toBe([
      "error TS2322: broken",
      "context line",
      "progress complete",
    ].join("\n"));
    expect(result.text).not.toContain("\r");
    expect(result.charsSaved).toBe(Math.max(0, rawLog.length - result.text.length));
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("sanitizes invalid context and line-count options", () => {
    const input = [
      "noise before",
      "error TS2322: broken",
      "context one",
      "context two",
      "noise after",
    ].join("\n");

    const nanResult = extractBuildLogErrors(input, {
      contextAfterError: Number.NaN,
      maxLines: Number.POSITIVE_INFINITY,
    });
    expect(nanResult.text).toBe([
      "error TS2322: broken",
      "context one",
      "context two",
    ].join("\n"));

    const negativeContextResult = extractBuildLogErrors(input, { contextAfterError: -4 });
    expect(negativeContextResult.text).toBe("error TS2322: broken");

    const tinyMaxLinesResult = extractBuildLogErrors(input, { maxLines: -1 });
    expect(tinyMaxLinesResult.text).toBe([
      "error TS2322: broken",
      "... (2 more lines omitted)",
    ].join("\n"));
    expect(tinyMaxLinesResult.truncated).toBe(true);
  });
});
