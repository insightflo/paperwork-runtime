import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as stab from "../services/heartbeat-stability.js";
import * as runctx from "../services/heartbeat-run-context.js";

/**
 * heartbeat-core stage2a Rust SSOT wiring tests (TS fallback removed; Rust binary is authoritative).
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
  stability-env) echo '{"qaStepActiveExecutionTimeoutMs":1,"runawayLogLimitBytes":2,"adapterFailedTransientRetryMaxSec":3,"noProgressAdvisoryThreshold":4,"noProgressAutoBlockThreshold":5,"noProgressWindowMs":6,"provider403RetryDelaysMin":[7],"provider403ReasonCodes":["RUST_ARM"]}' ;;
  stability-compute) echo '{"runawayAdvisorySoftBytes":424242,"stepAwareTimeoutMs":777,"stepTimeoutSignals":{"stepTimeoutSeconds":9,"isQaStep":true}}' ;;
  run-context) echo '{"readNonEmptyString":"rust-arm","taskKey":"rust-task","fallbackAttempt":9,"agentNameKey":"rust-agent","sameTaskScope":true}' ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/heartbeat-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "heartbeat-core-s2a-wiring-"));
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

const env = (p: Record<string, unknown>) => p as NodeJS.ProcessEnv;

const wireEnv = (e: NodeJS.ProcessEnv, cfg?: Record<string, unknown> | null) => ({
  qa: stab.resolveQaStepActiveExecutionTimeoutMs(e),
  runaway: stab.resolveRunawayLogLimitBytes(cfg, e),
  transient: stab.resolveAdapterFailedTransientRetryMaxSec(e),
  advisory: stab.resolveNoProgressAdvisoryThreshold(e),
  autoBlock: stab.resolveNoProgressAutoBlockThreshold(e),
  window: stab.resolveNoProgressWindowMs(e),
  delays: stab.resolveProvider403RetryDelaysMin(e),
  codes: stab.resolveProvider403LadderReasonCodes(e),
});
const wireCompute = () => ({
  soft: stab.resolveRunawayAdvisorySoftBytes(16 * 1024 * 1024),
  stepAware: stab.resolveStepAwareActiveExecutionTimeoutMs({
    baseMs: 100,
    contract: { stepTimeoutSeconds: 10 },
    qaStepActiveExecutionTimeoutMs: 2000,
  }),
  signals: stab.stepTimeoutSignalsFromStep({ timeoutSeconds: 5.9, type: " QA " }),
});
const wireCtx = () => ({
  read: runctx.readNonEmptyString("  a b  "),
  taskKey: runctx.deriveTaskKey({ taskKey: "  ", taskId: "t" }, { taskKey: "pk" }),
  runKey: runctx.runTaskKey({ contextSnapshot: { issueId: " i " } } as never),
  attempt: runctx.resolveAdapterFallbackAttempt({ fallbackAttempt: 3.9 }),
  agent: runctx.normalizeAgentNameKey("  AG Ent X  "),
  scope: runctx.isSameTaskScope("a", "b"),
});

describe("heartbeat-core stage2a Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_HEARTBEAT_CORE_BIN is unset", () => {
    expect(wireEnv(env({}), { runawayLogLimitBytes: 5e6 })).toEqual({
      qa: 1_800_000,
      runaway: 5_000_000,
      transient: 300,
      advisory: 2,
      autoBlock: 3,
      window: 21_600_000,
      delays: [5, 15, 30],
      codes: ["PROVIDER_AUTH_OR_FORBIDDEN_403", "PROVIDER_QUOTA_OR_AUTH_403"],
    });
    expect(wireCompute()).toEqual({
      soft: 10_066_329,
      stepAware: 10_000,
      signals: { stepTimeoutSeconds: 5, isQaStep: true },
    });
    expect(wireCtx()).toEqual({
      read: "a b",
      taskKey: "t",
      runKey: "i",
      attempt: 3,
      agent: "ag ent x",
      scope: false,
    });
  });

  it("canned bin proves the Rust binary is invoked directly", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", cannedBin);
    expect(wireEnv(env({}), null)).toEqual({
      qa: 1,
      runaway: 2,
      transient: 3,
      advisory: 4,
      autoBlock: 5,
      window: 6,
      delays: [7],
      codes: ["RUST_ARM"],
    });
    expect(wireCompute()).toEqual({
      soft: 424242,
      stepAware: 777,
      signals: { stepTimeoutSeconds: 9, isQaStep: true },
    });
    expect(wireCtx()).toEqual({
      read: "rust-arm",
      taskKey: "rust-task",
      runKey: "rust-task",
      attempt: 9,
      agent: "rust-agent",
      scope: true,
    });
  });

  it("explicit PAPERCLIP_HEARTBEAT_CORE_BIN override works", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", rustBin);
    expect(wireEnv(env({}), { runawayLogLimitBytes: 5e6 }).runaway).toBe(5_000_000);
    expect(wireCompute().stepAware).toBe(10_000);
    expect(wireCtx().taskKey).toBe("t");
  });

  it("fails closed on non-JSON stdout instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", garbageBin);
    expect(() => wireEnv(env({}), null)).toThrow(/bad_json/);
    expect(() => wireCompute()).toThrow(/bad_json/);
    expect(() => wireCtx()).toThrow(/bad_json/);
  });

  it("fails closed on non-zero exit instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", failingBin);
    expect(() => wireEnv(env({}), null)).toThrow(/boom/);
    expect(() => wireCompute()).toThrow(/boom/);
    expect(() => wireCtx()).toThrow(/boom/);
  });

  it("fails closed on missing binary path", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", path.join(dir, "does-not-exist"));
    expect(() => wireEnv(env({}), null)).toThrow(/spawn_error/);
    expect(() => wireCompute()).toThrow(/spawn_error/);
    expect(() => wireCtx()).toThrow(/spawn_error/);
  });

  it("fails closed on relative env path", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", "relative/paperclip-heartbeat-core");
    expect(() => wireEnv(env({}), null)).toThrow(/Invalid PAPERCLIP_HEARTBEAT_CORE_BIN/);
    expect(() => wireCompute()).toThrow(/Invalid PAPERCLIP_HEARTBEAT_CORE_BIN/);
    expect(() => wireCtx()).toThrow(/Invalid PAPERCLIP_HEARTBEAT_CORE_BIN/);
  });
});
