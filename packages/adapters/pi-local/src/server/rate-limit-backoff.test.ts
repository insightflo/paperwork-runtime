import { describe, expect, it } from "vitest";
import { classifyPiProviderErrorCode, detectPiRateLimit1302 } from "./execute-runtime-utils.js";

const A1_RATE_LIMIT_ERROR = `429: {"code":"1302","message":"Rate limit reached for requests"}`;

describe("detectPiRateLimit1302 and classifyPiProviderErrorCode", () => {
  it("detects the exact A1 Z.AI 429-1302 failure string from structured errors", () => {
    expect(detectPiRateLimit1302({ errors: [A1_RATE_LIMIT_ERROR], stdout: "", stderr: "" })).toBe(true);
    expect(classifyPiProviderErrorCode({ errors: [A1_RATE_LIMIT_ERROR], stdout: "", stderr: "" })).toBe("provider_rate_limited");
  });

  it("detects 429 combined with rate-limit wording or a trailing 1302 code", () => {
    expect(detectPiRateLimit1302({ errors: ["HTTP 429 Too Many Requests"], stdout: "", stderr: "" })).toBe(true);
    expect(detectPiRateLimit1302({ errors: ["request failed with 429, provider code 1302"], stdout: "", stderr: "" })).toBe(true);
    expect(detectPiRateLimit1302({ errors: ['{"code":1302,"message":"Rate limit reached for requests"}'], stdout: "", stderr: "" })).toBe(true);
  });

  it("classifies 503/529 overload errors as provider_overloaded", () => {
    expect(classifyPiProviderErrorCode({ errors: ["529 Overloaded"], stdout: "", stderr: "" })).toBe("provider_overloaded");
    expect(classifyPiProviderErrorCode({ errors: ["HTTP 503 Service Unavailable"], stdout: "", stderr: "" })).toBe("provider_overloaded");
  });

  it("does not flag ordinary errors without rate-limit or overload evidence", () => {
    expect(detectPiRateLimit1302({ errors: ["connection reset by peer"], stdout: "", stderr: "" })).toBe(false);
    expect(detectPiRateLimit1302({ errors: ["exit code 1302 from helper script"], stdout: "", stderr: "" })).toBe(false);
    expect(classifyPiProviderErrorCode({ errors: ["connection reset by peer"], stdout: "", stderr: "" })).toBeUndefined();
  });

  it("does not flag normal assistant output that merely mentions 429 or rate_limit", () => {
    const stdout = [
      JSON.stringify({
        type: "turn_end",
        message: { role: "assistant", content: "PR #429 fixed the rate_limit docs and issue 429" },
      }),
      JSON.stringify({ type: "agent_end", willRetry: false }),
      JSON.stringify({ type: "agent_settled" }),
    ].join("\n");
    expect(detectPiRateLimit1302({ errors: [], stdout, stderr: "", exitCode: 0 })).toBe(false);
  });

  it("falls back to stderr only for failed terminations", () => {
    expect(detectPiRateLimit1302({ errors: [], stdout: "", stderr: A1_RATE_LIMIT_ERROR, exitCode: 1 })).toBe(true);
    expect(detectPiRateLimit1302({ errors: [], stdout: "", stderr: A1_RATE_LIMIT_ERROR, exitCode: 0 })).toBe(false);
    expect(detectPiRateLimit1302({ errors: [], stdout: "", stderr: A1_RATE_LIMIT_ERROR })).toBe(false);
  });

  it("trusts stdout only for structured JSON error events on failed terminations", () => {
    const stdout = [
      JSON.stringify({ type: "auto_retry_end", success: false, finalError: A1_RATE_LIMIT_ERROR }),
    ].join("\n");
    expect(detectPiRateLimit1302({ errors: [], stdout, stderr: "", exitCode: 1 })).toBe(true);
    const noisy = `assistant text: we saw 429 once\n${JSON.stringify({ type: "error", message: "boom" })}`;
    expect(detectPiRateLimit1302({ errors: [], stdout: noisy, stderr: "", exitCode: 1 })).toBe(false);
  });
});
