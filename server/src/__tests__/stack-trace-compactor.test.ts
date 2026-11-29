import { describe, expect, it } from "vitest";
import { compactStackTrace } from "../services/stack-trace-compactor.js";

function userFrame(index: number): string {
  return `    at user${index} (/src/app/file${index}.ts:${index}:1)`;
}

describe("compactStackTrace", () => {
  it("leaves non-stack text untouched", () => {
    const input = "plain output\nnot a stack trace\n";

    expect(compactStackTrace(input)).toEqual({
      text: input,
      totalFrames: 0,
      keptFrames: 0,
      collapsedExternalCount: 0,
      droppedFrames: 0,
      charsSaved: 0,
    });
  });

  it("collapses consecutive node_modules and node:internal frames", () => {
    const input = [
      "Error: boom",
      "    at user (/src/app.ts:10:5)",
      "    at packageHandler (/repo/node_modules/pkg/index.js:1:1)",
      "    at runMain (node:internal/modules/run_main:23:11)",
      "    at afterUser (/src/after.ts:2:3)",
    ].join("\n");
    const result = compactStackTrace(input);

    expect(result.text).toBe([
      "Error: boom",
      "    at user (/src/app.ts:10:5)",
      "    ... (2 external frame(s) collapsed)",
      "    at afterUser (/src/after.ts:2:3)",
    ].join("\n"));
    expect(result.totalFrames).toBe(4);
    expect(result.keptFrames).toBe(2);
    expect(result.collapsedExternalCount).toBe(2);
    expect(result.droppedFrames).toBe(0);
    expect(result.charsSaved).toBe(input.length - result.text.length);
  });

  it("enforces the maxFrames cap with one omitted summary", () => {
    const frames = Array.from({ length: 15 }, (_, index) => userFrame(index + 1));
    const input = ["Error: boom", ...frames].join("\n");
    const result = compactStackTrace(input, { maxFrames: 3 });

    expect(result.text).toBe([
      "Error: boom",
      ...frames.slice(0, 3),
      "    ... (12 more frame(s) omitted)",
    ].join("\n"));
    expect(result.totalFrames).toBe(15);
    expect(result.keptFrames).toBe(3);
    expect(result.droppedFrames).toBe(12);
  });

  it("preserves error messages and Caused by header lines in place", () => {
    const input = [
      "Error: outer failure",
      "    at first (/src/first.ts:1:1)",
      "Caused by: inner failure",
      "    at second (/src/second.ts:2:2)",
    ].join("\n");
    const result = compactStackTrace(input);

    expect(result.text).toBe(input);
    expect(result.totalFrames).toBe(2);
    expect(result.keptFrames).toBe(2);
    expect(result.droppedFrames).toBe(0);
  });

  it("preserves external frames when collapseExternalFrames is false", () => {
    const input = [
      "Error: boom",
      "    at packageHandler (/repo/node_modules/pkg/index.js:1:1)",
      "    at runMain (node:internal/modules/run_main:23:11)",
      "    at user (/src/app.ts:10:5)",
    ].join("\n");
    const result = compactStackTrace(input, { collapseExternalFrames: false });

    expect(result.text).toBe(input);
    expect(result.totalFrames).toBe(3);
    expect(result.keptFrames).toBe(3);
    expect(result.collapsedExternalCount).toBe(0);
    expect(result.charsSaved).toBe(0);
  });

  it("normalizes CRLF line endings", () => {
    const input = "Error: boom\r\n    at user (/src/app.ts:1:1)\r\n";
    const result = compactStackTrace(input);

    expect(result.text).toBe("Error: boom\n    at user (/src/app.ts:1:1)\n");
    expect(result.text).not.toContain("\r");
    expect(result.totalFrames).toBe(1);
    expect(result.charsSaved).toBe(2);
  });

  it("sanitizes negative, NaN, and infinite maxFrames values", () => {
    const frames = Array.from({ length: 13 }, (_, index) => userFrame(index + 1));
    const input = ["Error: boom", ...frames].join("\n");

    const negative = compactStackTrace(input, { maxFrames: -2 });
    expect(negative.keptFrames).toBe(0);
    expect(negative.droppedFrames).toBe(13);
    expect(negative.text).toBe([
      "Error: boom",
      "    ... (13 more frame(s) omitted)",
    ].join("\n"));

    for (const maxFrames of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = compactStackTrace(input, { maxFrames });
      expect(result.keptFrames).toBe(12);
      expect(result.droppedFrames).toBe(1);
      expect(result.text).toContain("    ... (1 more frame(s) omitted)");
    }
  });
});
