import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyHeartbeatRunFailure,
  containsToolLimitLifecycleFailure,
  heartbeatRunFailureText,
} from "../services/heartbeat-failure-classification.js";
import { detectCodexAuthFailureForAutoBlock } from "../services/heartbeat-codex-auth-classification.js";

/**
 * heartbeat-core Rust SSOT wiring tests (TS fallback removed; Rust binary is authoritative).
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "crates/heartbeat-core/target/release/paperclip-heartbeat-core");

let dir: string;
let cannedBin: string;
let garbageBin: string;
let failingBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

/** Canned responses are rust-arm markers that differ from the domain outputs. */
const CANNED_SCRIPT = `in=$(cat)
case "$1" in
  classify-run-failure) echo '{"category":"adapter","reasonCode":"RUST_ARM","summary":"rust-arm","fallbackCandidates":["rust-arm-cand"]}' ;;
  run-failure-text) echo '"rust-arm-text"' ;;
  contains-tool-limit-failure) echo 'true' ;;
  detect-codex-auth-failure) case "$in" in *null_probe*) echo 'null' ;; *) echo '{"reasonCode":"CODEX_AUTH_RUST_ARM","authErrorCode":"rust_arm"}' ;; esac ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/heartbeat-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "heartbeat-core-wiring-"));
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom' >&2; exit 1");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const toolLimit = containsToolLimitLifecycleFailure as unknown as (run: unknown) => boolean;
const CLASSIFY_INPUT = { status: "failed", errorCode: "claude_api_error_529", stderrExcerpt: "ENOENT: no such file" };
const TEXT_INPUT = { errorCode: "  E1  ", errorMessage: "m", stderrExcerpt: "e" };
const RUN_INPUT = { stdoutExcerpt: "", stderrExcerpt: "", error: "plain adapter failure" };
const CODEX_INPUT = { adapterType: "codex_local", errorMessage: "auth error code: token_expired\nauth error: 401" };
const CODEX_MISS_INPUT = { adapterType: "codex_local", errorMessage: "no auth signal here" };

describe("heartbeat-core Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_HEARTBEAT_CORE_BIN is unset", () => {
    expect(classifyHeartbeatRunFailure(CLASSIFY_INPUT)).toMatchObject({
      category: "overload",
      reasonCode: "PROVIDER_OVERLOADED_529",
    });
    expect(heartbeatRunFailureText(TEXT_INPUT)).toBe("E1  \nm\ne");
    expect(toolLimit(RUN_INPUT)).toBe(false);
    expect(detectCodexAuthFailureForAutoBlock(CODEX_INPUT)).toEqual({
      reasonCode: "CODEX_AUTH_401_TOKEN_EXPIRED",
      authErrorCode: "token_expired",
    });
    expect(detectCodexAuthFailureForAutoBlock(CODEX_MISS_INPUT)).toBeNull();
  });

  it("canned bin proves the Rust binary is invoked directly", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", cannedBin);
    expect(classifyHeartbeatRunFailure(CLASSIFY_INPUT)).toEqual({
      category: "adapter",
      reasonCode: "RUST_ARM",
      summary: "rust-arm",
      fallbackCandidates: ["rust-arm-cand"],
    });
    expect(heartbeatRunFailureText(TEXT_INPUT)).toBe("rust-arm-text");
    expect(toolLimit(RUN_INPUT)).toBe(true);
    expect(detectCodexAuthFailureForAutoBlock(CODEX_INPUT)).toEqual({
      reasonCode: "CODEX_AUTH_RUST_ARM",
      authErrorCode: "rust_arm",
    });
  });

  it("canned null codex-auth response is accepted as a valid null result", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", cannedBin);
    expect(detectCodexAuthFailureForAutoBlock({
      adapterType: "codex_local",
      errorMessage: "auth error code: token_expired null_probe",
    })).toBeNull();
  });

  it("explicit PAPERCLIP_HEARTBEAT_CORE_BIN override works", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", rustBin);
    expect(classifyHeartbeatRunFailure(CLASSIFY_INPUT)).toMatchObject({
      category: "overload",
      reasonCode: "PROVIDER_OVERLOADED_529",
    });
    expect(heartbeatRunFailureText(TEXT_INPUT)).toBe("E1  \nm\ne");
  });

  it("fails closed on non-JSON stdout instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", garbageBin);
    expect(() => classifyHeartbeatRunFailure(CLASSIFY_INPUT)).toThrow(/bad_json/);
    expect(() => heartbeatRunFailureText(TEXT_INPUT)).toThrow(/bad_json/);
    expect(() => detectCodexAuthFailureForAutoBlock(CODEX_INPUT)).toThrow(/bad_json/);
  });

  it("fails closed on non-zero exit instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", failingBin);
    expect(() => classifyHeartbeatRunFailure(CLASSIFY_INPUT)).toThrow(/boom/);
    expect(() => heartbeatRunFailureText(TEXT_INPUT)).toThrow(/boom/);
    expect(() => toolLimit(RUN_INPUT)).toThrow(/boom/);
    expect(() => detectCodexAuthFailureForAutoBlock(CODEX_INPUT)).toThrow(/boom/);
  });

  it("fails closed on missing binary path", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", path.join(dir, "does-not-exist"));
    expect(() => classifyHeartbeatRunFailure(CLASSIFY_INPUT)).toThrow(/spawn_error/);
  });

  it("fails closed on relative env path", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", "relative/paperclip-heartbeat-core");
    expect(() => classifyHeartbeatRunFailure(CLASSIFY_INPUT)).toThrow(/Invalid PAPERCLIP_HEARTBEAT_CORE_BIN/);
  });

  it("fails closed when Rust rejects a lone-surrogate payload", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", rustBin);
    const input = { ...CLASSIFY_INPUT, errorMessage: "failure \uD800 message" };
    expect(() => classifyHeartbeatRunFailure(input)).toThrow(/surrogate|hex escape/i);
  });
});
