import { describe, expect, it } from "vitest";
import { compactToolErrorOutput } from "../services/tool-error-compactor.js";

describe("compactToolErrorOutput", () => {
  it("passes through a plain non-stack error unchanged", () => {
    const rawError = "Tool failed: invalid input\nPlease check the query.";

    expect(compactToolErrorOutput(rawError)).toEqual({
      text: rawError,
      keptFrames: 0,
      omittedFrames: 0,
      truncated: false,
    });
  });

  it("strips node_modules and node:internal frames by default", () => {
    const result = compactToolErrorOutput(
      [
        "Error: command failed",
        "    at runTool (/repo/src/tool.ts:10:5)",
        "    at loadPackage (/repo/node_modules/pkg/index.js:20:10)",
        "    at node:internal/modules/cjs/loader:1000:10",
        "    at main (/repo/src/main.ts:2:1)",
      ].join("\n"),
    );

    expect(result.text).toBe(
      [
        "Error: command failed",
        "    at runTool (/repo/src/tool.ts:10:5)",
        "    at main (/repo/src/main.ts:2:1)",
        "  ... (2 stack frames omitted)",
      ].join("\n"),
    );
    expect(result.keptFrames).toBe(2);
    expect(result.omittedFrames).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it("caps kept stack frames and counts excess frames as omitted", () => {
    const result = compactToolErrorOutput(
      [
        "Error: deep failure",
        "    at first (/repo/src/a.ts:1:1)",
        "    at second (/repo/src/b.ts:2:2)",
        "    at third (/repo/src/c.ts:3:3)",
        "    at fourth (/repo/src/d.ts:4:4)",
      ].join("\n"),
      { maxStackFrames: 2 },
    );

    expect(result.text).toBe(
      [
        "Error: deep failure",
        "    at first (/repo/src/a.ts:1:1)",
        "    at second (/repo/src/b.ts:2:2)",
        "  ... (2 stack frames omitted)",
      ].join("\n"),
    );
    expect(result.keptFrames).toBe(2);
    expect(result.omittedFrames).toBe(2);
  });

  it("keeps node_modules and node:internal frames when stripping is disabled", () => {
    const result = compactToolErrorOutput(
      [
        "Error: command failed",
        "    at loadPackage (/repo/node_modules/pkg/index.js:20:10)",
        "    at node:internal/modules/cjs/loader:1000:10",
      ].join("\n"),
      { stripNodeModulesFrames: false, maxStackFrames: 2 },
    );

    expect(result.text).toBe(
      [
        "Error: command failed",
        "    at loadPackage (/repo/node_modules/pkg/index.js:20:10)",
        "    at node:internal/modules/cjs/loader:1000:10",
      ].join("\n"),
    );
    expect(result.keptFrames).toBe(2);
    expect(result.omittedFrames).toBe(0);
  });

  it("truncates output longer than maxChars with the truncation marker", () => {
    const longMessage = `Error: ${"x".repeat(200)}`;
    const result = compactToolErrorOutput(longMessage, { maxChars: 80 });

    expect(result.text).toBe(`${longMessage.slice(0, 65)}\n...[truncated]`);
    expect(result.text).toHaveLength(80);
    expect(result.truncated).toBe(true);
    expect(result.keptFrames).toBe(0);
    expect(result.omittedFrames).toBe(0);
  });

  it("normalizes CRLF line endings before compacting", () => {
    const result = compactToolErrorOutput(
      "Error: command failed\r\n    at runTool (/repo/src/tool.ts:10:5)\r\n    at main (/repo/src/main.ts:2:1)",
    );

    expect(result.text).toBe(
      "Error: command failed\n    at runTool (/repo/src/tool.ts:10:5)\n    at main (/repo/src/main.ts:2:1)",
    );
    expect(result.text).not.toContain("\r");
    expect(result.keptFrames).toBe(2);
    expect(result.omittedFrames).toBe(0);
  });
});
