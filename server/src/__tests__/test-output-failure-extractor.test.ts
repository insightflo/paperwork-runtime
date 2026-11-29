import { describe, expect, it } from "vitest";
import { extractTestFailureSummary } from "../services/test-output-failure-extractor.js";

const INVALID_MAX_LINES = [
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
];

describe("extractTestFailureSummary", () => {
  it("handles empty input", () => {
    expect(extractTestFailureSummary("")).toEqual({
      text: "",
      passedLinesDropped: 0,
      keptLines: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("drops Vitest, Jest, and Cargo passing lines while keeping failures and summaries", () => {
    const input = [
      "✓ src/example.test.ts > passes",
      "",
      "PASS src/pass.test.ts",
      "test models::passes ... ok",
      "FAIL src/failing.test.ts",
      "× src/failing.test.ts > fails",
      "AssertionError: expected 1 to be 2",
      "    at runTest (src/failing.test.ts:12:3)",
      "Test Files  1 failed | 1 passed (2)",
      "Tests  1 failed | 2 passed (3)",
      "test result: FAILED. 1 failed; 2 passed",
    ].join("\n");

    const result = extractTestFailureSummary(input);

    expect(result.text).toBe([
      "[... 4 passing test line(s) omitted]",
      "FAIL src/failing.test.ts",
      "× src/failing.test.ts > fails",
      "AssertionError: expected 1 to be 2",
      "    at runTest (src/failing.test.ts:12:3)",
      "Test Files  1 failed | 1 passed (2)",
      "Tests  1 failed | 2 passed (3)",
      "test result: FAILED. 1 failed; 2 passed",
    ].join("\n"));
    expect(result.passedLinesDropped).toBe(4);
    expect(result.keptLines).toBe(7);
    expect(result.truncated).toBe(false);
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("drops blank lines after dropped passing lines but keeps unrelated blank lines", () => {
    const input = [
      "FAIL src/failing.test.ts",
      "",
      "✔ src/example.test.ts > passes",
      "",
      "",
      "ok src/other.test.ts",
      "",
      "AssertionError: expected true to be false",
    ].join("\n");

    const result = extractTestFailureSummary(input);

    expect(result.text).toBe([
      "[... 5 passing test line(s) omitted]",
      "FAIL src/failing.test.ts",
      "",
      "AssertionError: expected true to be false",
    ].join("\n"));
    expect(result.passedLinesDropped).toBe(5);
    expect(result.keptLines).toBe(3);
  });

  it("inserts one omitted-count marker when every input line is a passing line", () => {
    const result = extractTestFailureSummary([
      "✓ first passes",
      "✔ second passes",
      "PASS third.test.ts",
    ].join("\n"));

    expect(result.text).toBe("[... 3 passing test line(s) omitted]");
    expect(result.passedLinesDropped).toBe(3);
    expect(result.keptLines).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("truncates kept lines to maxLines and appends the omitted-line count", () => {
    const result = extractTestFailureSummary(
      [
        "FAIL src/failing.test.ts",
        "AssertionError: expected 1 to be 2",
        "    at runTest (src/failing.test.ts:12:3)",
        "Test Files  1 failed (1)",
      ].join("\n"),
      { maxLines: 2 },
    );

    expect(result.text).toBe([
      "FAIL src/failing.test.ts",
      "AssertionError: expected 1 to be 2",
      "... (2 more lines omitted)",
    ].join("\n"));
    expect(result.keptLines).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it("puts the passing-line marker before truncated failure lines", () => {
    const result = extractTestFailureSummary(
      [
        "✓ src/example.test.ts > passes",
        "FAIL src/failing.test.ts",
        "AssertionError: expected 1 to be 2",
        "    at runTest (src/failing.test.ts:12:3)",
      ].join("\n"),
      { maxLines: 1 },
    );

    expect(result.text).toBe([
      "[... 1 passing test line(s) omitted]",
      "FAIL src/failing.test.ts",
      "... (2 more lines omitted)",
    ].join("\n"));
    expect(result.passedLinesDropped).toBe(1);
    expect(result.keptLines).toBe(1);
    expect(result.truncated).toBe(true);
  });

  it("normalizes CRLF line endings before extracting failures", () => {
    const result = extractTestFailureSummary(
      "PASS src/passing-tests/has/a/rather/long/path/that/is/omitted.test.ts\r\nFAIL src/failing.test.ts\r\nAssertionError: expected 1 to be 2",
    );

    expect(result.text).toBe([
      "[... 1 passing test line(s) omitted]",
      "FAIL src/failing.test.ts",
      "AssertionError: expected 1 to be 2",
    ].join("\n"));
    expect(result.text).not.toContain("\r");
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("sanitizes negative and non-finite maxLines values to the default", () => {
    const input = Array.from({ length: 130 }, (_value, index) => `detail line ${index}`).join("\n");
    const defaultResult = extractTestFailureSummary(input);

    expect(defaultResult.keptLines).toBe(120);
    expect(defaultResult.truncated).toBe(true);

    for (const maxLines of INVALID_MAX_LINES) {
      expect(extractTestFailureSummary(input, { maxLines })).toEqual(defaultResult);
    }
  });

  it("floors positive maxLines values and clamps them to at least one line", () => {
    const input = [
      "FAIL src/failing.test.ts",
      "AssertionError: expected 1 to be 2",
      "    at runTest (src/failing.test.ts:12:3)",
    ].join("\n");

    const floored = extractTestFailureSummary(input, { maxLines: 2.9 });
    expect(floored.keptLines).toBe(2);
    expect(floored.text).toContain("... (1 more lines omitted)");

    const clamped = extractTestFailureSummary(input, { maxLines: 0.5 });
    expect(clamped.keptLines).toBe(1);
    expect(clamped.text).toContain("... (2 more lines omitted)");
  });

  it("computes charsSaved from the original raw output length", () => {
    const rawOutput = "PASS src/passing-tests/has/a/rather/long/path/that/is/omitted.test.ts\r\nFAIL src/failing.test.ts";
    const result = extractTestFailureSummary(rawOutput);

    expect(result.charsSaved).toBe(Math.max(0, rawOutput.length - result.text.length));
    expect(result.charsSaved).toBeGreaterThan(0);
  });
});
