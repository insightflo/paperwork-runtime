import { describe, expect, it } from "vitest";
import { buildPiExecutionResult } from "./execute-runtime-utils.js";
import { parsePiJsonl } from "./parse.js";

describe("buildPiExecutionResult", () => {
  it("preserves cumulative usage, model, provider, biller, costUsd, and session fields when timedOut is true", () => {
    const stdout = [
      JSON.stringify({
        type: "turn_end",
        message: {
          role: "assistant",
          content: "partial findings",
          usage: { input: 12_000, output: 450, cacheRead: 30_000, cost: { total: 0.024 } },
        },
      }),
      JSON.stringify({
        type: "turn_end",
        message: {
          role: "assistant",
          content: "more findings",
          usage: { input: 6_500, output: 750, cacheRead: 10_000, cost: { total: 0.015 } },
        },
      }),
    ].join("\n");

    const parsed = parsePiJsonl(stdout);
    const result = buildPiExecutionResult({
      proc: { exitCode: null, signal: "SIGTERM", timedOut: true, stdout, stderr: "still running\n" },
      parsed,
      turnLoopAbort: null,
      processTreeShutdown: null,
      sessionFile: "/tmp/sessions/s1.jsonl",
      cwd: "/tmp/workspace",
      timeoutSec: 180,
      provider: "ocx",
      biller: "ocx",
      model: "provider/model-example/glm-5.3-flash",
      unknownSession: false,
    });

    expect(result.timedOut).toBe(true);
    expect(result.errorCode).toBe("timeout");
    expect(result.errorMessage).toBe("Timed out after 180s");
    expect(result.clearSession).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.signal).toBe("SIGTERM");
    expect(result.usage).toEqual({
      inputTokens: 18_500,
      outputTokens: 1_200,
      cachedInputTokens: 40_000,
      peakTurnContextTokens: 42_000,
      lastTurnContextTokens: 16_500,
    });
    expect(result.provider).toBe("ocx");
    expect(result.biller).toBe("ocx");
    expect(result.model).toBe("provider/model-example/glm-5.3-flash");
    expect(result.costUsd).toBeCloseTo(0.039);
    expect(result.costPricingStatus).toBe("measured");
    expect(result.sessionId).toBe("/tmp/sessions/s1.jsonl");
    expect(result.sessionParams).toEqual({ sessionId: "/tmp/sessions/s1.jsonl", cwd: "/tmp/workspace" });
    expect(result.resultJson).toEqual({ stdout, stderr: "still running\n" });
    expect(result.summary).toBe("more findings");
  });

  it("fails exit-0 truncated runs with output_length_exceeded while preserving usage and session", () => {
    const stdout = JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        stopReason: "length",
        content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "-" }],
        usage: { input: 12187, output: 16384, cacheRead: 0, cost: { total: 0.042 } },
      },
    });
    const parsed = parsePiJsonl(stdout);
    const result = buildPiExecutionResult({
      proc: { exitCode: 0, signal: null, timedOut: false, stdout, stderr: "" },
      parsed,
      turnLoopAbort: null,
      processTreeShutdown: null,
      sessionFile: "/tmp/sessions/s2.jsonl",
      cwd: "/tmp/workspace",
      timeoutSec: 180,
      provider: "ocx",
      biller: "ocx",
      model: "provider/model-example/glm-5.3-flash",
      unknownSession: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("output_length_exceeded");
    expect(result.errorMessage).toContain("stopReason=length");
    expect(result.clearSession).toBe(false);
    expect(result.usage).toMatchObject({ inputTokens: 12187, outputTokens: 16384, cachedInputTokens: 0 });
    expect(result.costUsd).toBeCloseTo(0.042);
    expect(result.resultJson).toEqual({
      stdout,
      stderr: "",
      truncated: true,
      stopReason: "length",
      toolCallCount: 0,
    });
  });

  it("keeps resultJson backward-compatible and errorCode undefined on normal non-truncated output", () => {
    const stdout = JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Done cleanly" }],
        usage: { input: 100, output: 20, cacheRead: 0 },
      },
    });
    const parsed = parsePiJsonl(stdout);
    const result = buildPiExecutionResult({
      proc: { exitCode: 0, signal: null, timedOut: false, stdout, stderr: "" },
      parsed,
      turnLoopAbort: null,
      processTreeShutdown: null,
      sessionFile: "/tmp/sessions/s3.jsonl",
      cwd: "/tmp/workspace",
      timeoutSec: 180,
      provider: "ocx",
      biller: "ocx",
      model: "provider/model-example/glm-5.3-flash",
      unknownSession: false,
    });

    expect(result.exitCode).toBe(0);
    expect(result.errorCode).toBeUndefined();
    expect(result.errorMessage).toBeNull();
    expect(result.resultJson).toEqual({ stdout, stderr: "" });
  });
});
