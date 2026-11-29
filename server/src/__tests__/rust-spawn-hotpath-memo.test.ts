// @vitest-environment node
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { parseCron, validateCron } from "../services/cron.js";
import * as stab from "../services/heartbeat-stability.js";
import { readNonEmptyString, resolveAdapterFallbackAttempt } from "../services/heartbeat-run-context.js";
import { createRustResultMemo } from "../services/rust-result-memo.js";
import { isSensitiveToolEnvKey } from "../services/tool-env-sensitivity.js";
import { toolErrorSignatureKeyViaRust } from "../services/tool-hygiene-core-client.js";
import { normalizeToolErrorSignature } from "../services/tool-result-hygiene.js";

const dir = mkdtempSync(path.join(tmpdir(), "rust-spawn-hotpath-memo-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function writeCountingBin(name: string, responses: Record<string, unknown>) {
  const binPath = path.join(dir, name);
  const countPath = path.join(dir, `${name}.count`);
  const cases = Object.entries(responses)
    .map(([subcommand, response]) => `  ${subcommand}) printf '%s\\n' ${shellQuote(JSON.stringify(response))} ;;`)
    .join("\n");
  writeFileSync(binPath, `#!/bin/bash
cat >/dev/null
printf x >> ${shellQuote(countPath)}
case "$1" in
${cases}
esac
`, "utf8");
  chmodSync(binPath, 0o755);
  return {
    binPath,
    count: () => (existsSync(countPath) ? readFileSync(countPath, "utf8").length : 0),
  };
}

describe("rust result memo primitive", () => {
  it("clones object results, expires entries, and evicts the oldest entry", () => {
    let now = 0;
    const memo = createRustResultMemo({ ttlMs: 10, maxEntries: 2, now: () => now });
    memo.set("object", { values: [1] });
    const hit = memo.get<{ values: number[] }>("object");
    hit?.values.push(2);
    expect(memo.get("object")).toEqual({ values: [1] });
    now = 11;
    expect(memo.get("object")).toBeUndefined();

    memo.set("a", "a");
    memo.set("b", "b");
    memo.set("c", "c");
    expect(memo.get("a")).toBeUndefined();
    expect(memo.get("c")).toBe("c");
  });
});

describe("schedule-core hot-path memoization", () => {
  it("memoizes repeated static parse/validate results without leaking mutations", () => {
    const fixture = writeCountingBin("schedule-core", {
      parse: {
        ok: true,
        parsed: { minutes: [7, 11], hours: [3], daysOfMonth: [1], months: [1], daysOfWeek: [2] },
      },
      validate: { valid: true, error: null },
    });
    vi.stubEnv("PAPERCLIP_SCHEDULE_CORE_BIN", fixture.binPath);

    const expression = "7,11 3 * * 2";
    const first = parseCron(expression);
    expect(first.minutes).toEqual([7, 11]);
    expect(fixture.count()).toBe(1);
    first.minutes[0] = 99;

    expect(parseCron(expression).minutes).toEqual([7, 11]);
    expect(parseCron(expression).hours).toEqual([3]);
    expect(fixture.count()).toBe(1);

    expect(validateCron(expression)).toBeNull();
    expect(validateCron(expression)).toBeNull();
    expect(fixture.count()).toBe(2);
  });
});

describe("heartbeat-core stage2a hot-path memoization", () => {
  it("shares one stability-env spawn across resolvers and re-keys implicit process env", () => {
    const fixture = writeCountingBin("heartbeat-core", {
      "stability-env": {
        qaStepActiveExecutionTimeoutMs: 11,
        runawayLogLimitBytes: 22,
        adapterFailedTransientRetryMaxSec: 33,
        noProgressAdvisoryThreshold: 44,
        noProgressAutoBlockThreshold: 55,
        noProgressWindowMs: 66,
        provider403RetryDelaysMin: [7],
        provider403ReasonCodes: ["RUST_ARM"],
      },
    });
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", fixture.binPath);
    vi.stubEnv("PAPERCLIP_NO_PROGRESS_ADVISORY_THRESHOLD", "2");

    expect(stab.resolveQaStepActiveExecutionTimeoutMs()).toBe(11);
    expect(stab.resolveNoProgressAdvisoryThreshold()).toBe(44);
    expect(fixture.count()).toBe(1);

    vi.stubEnv("PAPERCLIP_NO_PROGRESS_ADVISORY_THRESHOLD", "5");
    expect(stab.resolveNoProgressAdvisoryThreshold()).toBe(44);
    expect(fixture.count()).toBe(2);

    const customEnv = { PAPERCLIP_NO_PROGRESS_ADVISORY_THRESHOLD: "7" } as NodeJS.ProcessEnv;
    expect(stab.resolveQaStepActiveExecutionTimeoutMs(customEnv)).toBe(11);
    expect(stab.resolveNoProgressAdvisoryThreshold(customEnv)).toBe(44);
    expect(fixture.count()).toBe(3);

    customEnv.PAPERCLIP_NO_PROGRESS_ADVISORY_THRESHOLD = "8";
    expect(stab.resolveNoProgressAdvisoryThreshold(customEnv)).toBe(44);
    expect(fixture.count()).toBe(4);
  });

  it("returns exact trivial run-context results without spawning and keeps transforms in Rust", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", path.join(dir, "missing-heartbeat-core"));

    expect(readNonEmptyString(undefined)).toBeNull();
    expect(readNonEmptyString(0)).toBeNull();
    expect(readNonEmptyString(" \t\n")).toBeNull();
    expect(readNonEmptyString("clean-task-id")).toBe("clean-task-id");
    expect(() => readNonEmptyString(" needs-rust-trim ")).toThrow(/spawn_error/);

    expect(resolveAdapterFallbackAttempt(null)).toBe(0);
    expect(resolveAdapterFallbackAttempt({})).toBe(0);
    expect(resolveAdapterFallbackAttempt({ fallbackAttempt: 0 })).toBe(0);
    expect(resolveAdapterFallbackAttempt({ fallbackAttempt: Number.NaN })).toBe(0);
    expect(resolveAdapterFallbackAttempt({ fallbackAttempt: 2 })).toBe(2);
  });
});

describe("tool-hygiene hot-path memoization", () => {
  it("memoizes repeated pure error signatures and sensitive-key decisions", () => {
    const fixture = writeCountingBin("tool-hygiene-core", {
      "normalize-tool-error-signature": "rust-norm",
      "tool-error-signature-key": "rust-key",
      "is-sensitive-tool-env-key": true,
    });
    vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", fixture.binPath);

    expect(normalizeToolErrorSignature("HTTP 500 duplicate")).toBe("rust-norm");
    expect(normalizeToolErrorSignature("HTTP 500 duplicate")).toBe("rust-norm");
    expect(fixture.count()).toBe(1);

    expect(normalizeToolErrorSignature("HTTP 500 other")).toBe("rust-norm");
    expect(fixture.count()).toBe(2);

    expect(toolErrorSignatureKeyViaRust("search", 500, "HTTP 500 duplicate")).toBe("rust-key");
    expect(toolErrorSignatureKeyViaRust("search", 500, "HTTP 500 duplicate")).toBe("rust-key");
    expect(fixture.count()).toBe(3);

    expect(isSensitiveToolEnvKey("API_KEY")).toBe(true);
    expect(isSensitiveToolEnvKey("API_KEY")).toBe(true);
    expect(fixture.count()).toBe(4);
  });
});
