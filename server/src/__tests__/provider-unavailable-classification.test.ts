// [PROVIDER-OUTAGE-FAILOVER S1a] 계정 수준 provider 장애의 단일 판정 테이블과 텍스트 분류 경계를 검증한다.
// - 라이브 사고 메시지(429 Weekly/Monthly Limit Exhausted / Upgrade to Pro)를 그대로 재생한다.
// - 짧은 429/리셋 ≤15분은 오늘의 백오프 동작을 유지해야 한다(분류 없음).
// - devin_local 은 실패 run 의 stderr 에서만 entitlement 코드를 낸다(stdout 은 절대 스캔 금지).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AdapterExecutionContext } from "@paperwork/adapter-utils";
import { execute, isDevinLocalEntitlementRequiredStderr } from "../adapters/devin-local/execute.js";
import {
  PROVIDER_UNAVAILABLE_REASON_BY_ERROR_CODE,
  buildProviderUnavailableTargetKey,
  classifyProviderQuotaExhausted,
  providerUnavailableReasonForErrorCode,
  resolveProviderUnavailableFromFailure,
} from "../services/provider-unavailable.js";

const NOW_MS = Date.parse("2026-12-23T05:11:00.000Z");
const inMinutes = (minutes: number) => new Date(NOW_MS + minutes * 60_000);
// [provider-reset-timezone stage 1] 스탬프는 같은 UTC instant 에 명시적 Z 를 초 뒤에 붙인다 —
//   zone-less 기본 해석이 바뀌어도 이 fixture 들의 instant 는 변하지 않는다(assertion 불변).
const resetStamp = (minutes: number) => {
  const d = inMinutes(minutes);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
};

const LIVE_QUOTA_ERROR = (minutes: number) =>
  `Error: 429 <http 429> Weekly/Monthly Limit Exhausted. Your limit will reset at ${resetStamp(minutes)}`;
const LIVE_ENTITLEMENT_STDERR = "Error: Upgrade to Pro to access this model (https://devin.ai/pricing)";

describe("provider unavailable reason table", () => {
  it("maps the typed codes to quota/entitlement/auth reasons", () => {
    expect(PROVIDER_UNAVAILABLE_REASON_BY_ERROR_CODE).toMatchObject({
      provider_quota_exhausted: "quota_exhausted",
      provider_entitlement_required: "entitlement",
      provider_auth_required: "auth",
      codex_auth_required: "auth",
      auth_failed: "auth",
      unauthorized: "auth",
    });
    expect(providerUnavailableReasonForErrorCode("provider_entitlement_required")).toBe("entitlement");
    expect(providerUnavailableReasonForErrorCode("unauthorized")).toBe("auth");
  });

  it("excludes claude_auth_required (stdout-scan detector) and codex_auth_401_* (existing auto-block rule stays authoritative)", () => {
    expect(providerUnavailableReasonForErrorCode("claude_auth_required")).toBeNull();
    expect(providerUnavailableReasonForErrorCode("codex_auth_401_login_expired")).toBeNull();
    expect(providerUnavailableReasonForErrorCode("adapter_failed")).toBeNull();
    expect(providerUnavailableReasonForErrorCode(null)).toBeNull();
  });
});

describe("classifyProviderQuotaExhausted", () => {
  it("replays the live weekly-limit 429 verbatim and yields the explicit reset", () => {
    expect(classifyProviderQuotaExhausted({ errorText: LIVE_QUOTA_ERROR(120), nowMs: NOW_MS })).toEqual({
      resetsAtMs: inMinutes(120).getTime(),
    });
  });

  it("replays the live monthly-limit variant too", () => {
    const text = `429: monthly limit exhausted — your limit will reset at ${resetStamp(60 * 26)}`;
    expect(classifyProviderQuotaExhausted({ errorText: text, nowMs: NOW_MS })).toEqual({
      resetsAtMs: inMinutes(60 * 26).getTime(),
    });
  });

  it("keeps a reset within 15 minutes on the ordinary backoff path (no classification)", () => {
    expect(classifyProviderQuotaExhausted({ errorText: LIVE_QUOTA_ERROR(5), nowMs: NOW_MS })).toBeNull();
  });

  it("keeps a bare 429 without a reset time on the ordinary backoff path", () => {
    expect(classifyProviderQuotaExhausted({ errorText: "429 Too Many Requests", nowMs: NOW_MS })).toBeNull();
    expect(classifyProviderQuotaExhausted({ errorText: "rate limit reached for requests", nowMs: NOW_MS })).toBeNull();
  });

  it("ignores quota-looking words without a quota signal", () => {
    expect(classifyProviderQuotaExhausted({ errorText: `reset at ${resetStamp(120)}`, nowMs: NOW_MS })).toBeNull();
  });
});

describe("resolveProviderUnavailableFromFailure", () => {
  it("derives quota_exhausted from an untyped adapter_failed stderr with a long reset", () => {
    expect(
      resolveProviderUnavailableFromFailure({
        errorCode: "adapter_failed",
        errorMessage: LIVE_QUOTA_ERROR(120),
        nowMs: NOW_MS,
      }),
    ).toEqual({ reason: "quota_exhausted", resetsAtMs: inMinutes(120).getTime() });
  });

  it("maps a typed entitlement code without inventing a reset", () => {
    expect(
      resolveProviderUnavailableFromFailure({ errorCode: "provider_entitlement_required", errorMessage: LIVE_ENTITLEMENT_STDERR, nowMs: NOW_MS }),
    ).toEqual({ reason: "entitlement", resetsAtMs: null });
  });

  it("maps a typed quota code and keeps a bounded hold when no reset is parseable", () => {
    expect(
      resolveProviderUnavailableFromFailure({ errorCode: "provider_quota_exhausted", errorMessage: "quota exhausted", nowMs: NOW_MS }),
    ).toEqual({ reason: "quota_exhausted", resetsAtMs: null });
  });

  it("returns null for an ordinary short 429 and for model-misconfiguration text", () => {
    expect(
      resolveProviderUnavailableFromFailure({ errorCode: "provider_rate_limited", errorMessage: "429 Too Many Requests", nowMs: NOW_MS }),
    ).toBeNull();
    expect(
      resolveProviderUnavailableFromFailure({ errorCode: "adapter_failed", errorMessage: "API Error: 400 Param Incorrect", nowMs: NOW_MS }),
    ).toBeNull();
  });
});

describe("buildProviderUnavailableTargetKey", () => {
  it("prefers the entry provider/model and falls back to the config, never a result model", () => {
    expect(
      buildProviderUnavailableTargetKey({
        adapterType: "devin_local",
        entry: { provider: "devin", model: "swe-2-flash-medium" },
        config: { provider: "other", model: "primary-model" },
      }),
    ).toEqual({ adapterType: "devin_local", provider: "devin", model: "swe-2-flash-medium" });
    expect(
      buildProviderUnavailableTargetKey({
        adapterType: "devin_local",
        entry: null,
        config: { provider: "devin", model: "primary-model" },
      }),
    ).toEqual({ adapterType: "devin_local", provider: "devin", model: "primary-model" });
  });
});

describe("devin_local entitlement detection", () => {
  it("detects the live upgrade-to-pro stderr", () => {
    expect(isDevinLocalEntitlementRequiredStderr(LIVE_ENTITLEMENT_STDERR)).toBe(true);
    expect(isDevinLocalEntitlementRequiredStderr("Error: session not found\n")).toBe(false);
    expect(isDevinLocalEntitlementRequiredStderr("")).toBe(false);
  });
});

describe("devin_local execute entitlement error code", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function runFakeDevinCli(script: string) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-devin-entitlement-"));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const command = path.join(root, "devin-fake.cjs");
    await fs.writeFile(command, script);
    await fs.chmod(command, 0o755);
    const ctx: AdapterExecutionContext = {
      runId: `run-devin-${path.basename(root)}`,
      agent: { id: "agent-1", companyId: "company-1", name: "Devin worker", adapterType: "devin_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command,
        cwd: root,
        env: { HOME: path.join(root, "home"), XDG_DATA_HOME: path.join(root, "xdg") },
        timeoutSec: 20,
      },
      context: {},
      onLog: async () => {},
    };
    return execute(ctx);
  }

  it("emits provider_entitlement_required when the failed run's stderr matches the live upgrade message", async () => {
    const result = await runFakeDevinCli(`#!/usr/bin/env node
process.stderr.write(${JSON.stringify(`${LIVE_ENTITLEMENT_STDERR}\n`)});
process.exit(1);
`);
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBe(LIVE_ENTITLEMENT_STDERR);
    expect(result.errorCode).toBe("provider_entitlement_required");
  });

  it("never scans stdout: the same text on stdout with empty stderr stays a plain adapter failure", async () => {
    const result = await runFakeDevinCli(`#!/usr/bin/env node
process.stdout.write(${JSON.stringify(`${LIVE_ENTITLEMENT_STDERR}\n`)});
process.exit(1);
`);
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBeNull();
  });

  it("keeps successful runs free of the entitlement code", async () => {
    const result = await runFakeDevinCli(`#!/usr/bin/env node
process.stdout.write("work done\\n");
process.exit(0);
`);
    expect(result.exitCode).toBe(0);
    expect(result.errorCode).toBeNull();
    expect(result.errorMessage).toBeNull();
  });
});
