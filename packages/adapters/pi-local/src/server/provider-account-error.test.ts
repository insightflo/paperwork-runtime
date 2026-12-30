// [PROVIDER-OUTAGE-FAILOVER S1c] pi_local 계정 수준 오류 코드는 구조화된 parsed.errors 와
// 실패 run 의 stderr 에서만 나온다 — 모델 출력/stdout 산문에서는 절대 나오지 않는다.
import { describe, expect, it } from "vitest";
import { buildPiExecutionResult, classifyPiProviderErrorCode } from "./execute-runtime-utils.js";
import { parsePiJsonl } from "./parse.js";

const AUTH_ERROR_EVENT = JSON.stringify({ type: "error", message: "HTTP 401 Unauthorized: invalid API key for provider ocx" });
const ENTITLEMENT_STDERR = "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)";

describe("classifyPiProviderErrorCode account-level codes", () => {
  it("emits provider_auth_required from structured parsed errors", () => {
    expect(
      classifyPiProviderErrorCode({ errors: ["HTTP 401 Unauthorized: invalid API key for provider ocx"], stdout: "", stderr: "", exitCode: null }),
    ).toBe("provider_auth_required");
    expect(
      classifyPiProviderErrorCode({ errors: ["provider authentication failed: api key expired"], stdout: "", stderr: "", exitCode: 0 }),
    ).toBe("provider_auth_required");
  });

  it("emits provider_entitlement_required from structured parsed errors", () => {
    expect(
      classifyPiProviderErrorCode({ errors: ["plan upgrade required to access this model"], stdout: "", stderr: "", exitCode: 1 }),
    ).toBe("provider_entitlement_required");
  });

  it("classifies messages carrying both an auth trigger and entitlement wording as provider_entitlement_required", () => {
    expect(
      classifyPiProviderErrorCode({ errors: ["403 Forbidden: upgrade to pro to access this model"], stdout: "", stderr: "", exitCode: null }),
    ).toBe("provider_entitlement_required");
    expect(
      classifyPiProviderErrorCode({ errors: ["Unauthorized: upgrade your plan to use this model"], stdout: "", stderr: "", exitCode: null }),
    ).toBe("provider_entitlement_required");
    expect(
      classifyPiProviderErrorCode({ errors: [], stdout: "", stderr: "Unauthorized: upgrade your plan to use this model", exitCode: 1 }),
    ).toBe("provider_entitlement_required");
  });

  it("emits the codes from failed-run stderr only, never from a successful run's stderr", () => {
    expect(
      classifyPiProviderErrorCode({ errors: [], stdout: "", stderr: ENTITLEMENT_STDERR, exitCode: 1 }),
    ).toBe("provider_entitlement_required");
    expect(
      classifyPiProviderErrorCode({ errors: [], stdout: "", stderr: "403 Forbidden: api key revoked", exitCode: 2 }),
    ).toBe("provider_auth_required");
    expect(
      classifyPiProviderErrorCode({ errors: [], stdout: "", stderr: ENTITLEMENT_STDERR, exitCode: 0 }),
    ).toBeUndefined();
    expect(
      classifyPiProviderErrorCode({ errors: [], stdout: "", stderr: ENTITLEMENT_STDERR, exitCode: null }),
    ).toBeUndefined();
  });

  it("never classifies from model output or stdout prose", () => {
    const stdoutProse = `assistant said: ${ENTITLEMENT_STDERR}\nHTTP 401 Unauthorized`;
    expect(
      classifyPiProviderErrorCode({ errors: [], stdout: stdoutProse, stderr: "", exitCode: 1 }),
    ).toBeUndefined();
  });

  it("keeps the existing rate-limit and overload classification intact", () => {
    expect(
      classifyPiProviderErrorCode({ errors: ["429 rate limit reached for requests"], stdout: "", stderr: "" }),
    ).toBe("provider_rate_limited");
    expect(
      classifyPiProviderErrorCode({ errors: ["529 Overloaded"], stdout: "", stderr: "" }),
    ).toBe("provider_overloaded");
    expect(
      classifyPiProviderErrorCode({ errors: [], stdout: "", stderr: "529 overloaded", exitCode: 1 }),
    ).toBe("provider_overloaded");
  });
});

describe("buildPiExecutionResult account-level codes", () => {
  it("carries provider_auth_required from a structured stdout error event into the failed result", () => {
    const stdout = [
      JSON.stringify({ type: "turn_start" }),
      AUTH_ERROR_EVENT,
    ].join("\n");
    const parsed = parsePiJsonl(stdout);
    expect(parsed.errors).toHaveLength(1);
    const result = buildPiExecutionResult({
      proc: { exitCode: 1, signal: null, timedOut: false, stdout, stderr: "" },
      parsed,
      turnLoopAbort: null,
      processTreeShutdown: null,
      sessionFile: "/tmp/sessions/s1.jsonl",
      cwd: "/tmp/workspace",
      timeoutSec: 180,
      provider: "ocx",
      biller: "ocx",
      model: "ocx/glm-5.3-flash",
      unknownSession: false,
    });
    expect(result.errorCode).toBe("provider_auth_required");
    expect(result.exitCode).toBe(1);
  });

  it("carries provider_entitlement_required from failed-run stderr into the failed result", () => {
    const stdout = JSON.stringify({
      type: "turn_end",
      message: { role: "assistant", content: "partial", usage: { input: 10, output: 2, cacheRead: 0 } },
    });
    const parsed = parsePiJsonl(stdout);
    const result = buildPiExecutionResult({
      proc: { exitCode: 1, signal: null, timedOut: false, stdout, stderr: `${ENTITLEMENT_STDERR}\n` },
      parsed,
      turnLoopAbort: null,
      processTreeShutdown: null,
      sessionFile: "/tmp/sessions/s2.jsonl",
      cwd: "/tmp/workspace",
      timeoutSec: 180,
      provider: "ocx",
      biller: "ocx",
      model: "ocx/glm-5.3-flash",
      unknownSession: false,
    });
    expect(result.errorCode).toBe("provider_entitlement_required");
  });

  it("does not emit the codes when the same text is only model output on stdout of a successful run", () => {
    const stdout = JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `Upgrade to Pro to access this model — HTTP 401 Unauthorized` }],
        usage: { input: 10, output: 2, cacheRead: 0 },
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
      model: "ocx/glm-5.3-flash",
      unknownSession: false,
    });
    expect(result.errorCode).toBeUndefined();
    expect(result.exitCode).toBe(0);
  });
});
