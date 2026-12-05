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
});
