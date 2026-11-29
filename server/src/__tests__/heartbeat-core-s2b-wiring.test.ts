import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeSessionResetReason,
  hasWorkflowQaReworkContract,
  shouldResetTaskSessionForWake,
} from "../services/heartbeat-session-reset.js";
import {
  canApplyMissingWorkProductRegistrationGate,
  resolveStepRunRequiresWorkProduct,
} from "../services/heartbeat-output-validation.js";
import { hasRunProgressEvidenceViaRust } from "../services/heartbeat-core-client-s2b.js";

/**
 * heartbeat-core stage2b Rust SSOT wiring tests (TS fallback removed; Rust binary is authoritative).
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
  session-reset) case "$in" in *null_probe*) echo '{"hasQaReworkContract":false,"shouldReset":false,"reason":null}' ;; *) echo '{"hasQaReworkContract":true,"shouldReset":true,"reason":"RUST_ARM"}' ;; esac ;;
  output-validation) case "$in" in *null_probe*) echo '{"gate":false}' ;; *) echo '{"gate":true,"stepRequires":true}' ;; esac ;;
  progress-evidence) echo 'true' ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(
    cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/heartbeat-core/Cargo.toml")],
    { stdio: "inherit" },
  );
  dir = await mkdtemp(path.join(tmpdir(), "heartbeat-core-s2b-wiring-"));
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  failingBin = await writeBin("failing", "cat >/dev/null; echo boom >&2; exit 1");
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

type Ctx = Record<string, unknown> | null | undefined;
const resetTriplet = (ctx: Ctx) => ({
  has: hasWorkflowQaReworkContract(ctx),
  should: shouldResetTaskSessionForWake(ctx),
  reason: describeSessionResetReason(ctx),
});
const gateCall = (p: { issue: unknown; flag?: boolean }) =>
  canApplyMissingWorkProductRegistrationGate(p.issue as never, p.flag as never);

type ProgressInput = Parameters<typeof hasRunProgressEvidenceViaRust>[0];
const date = (ms: number | null) => (ms === null ? null : new Date(ms));
const progressCase = (
  run: { id: unknown; startedAt: number | null; finishedAt: number | null; createdAt: number },
  workProductRunIds: unknown[],
  transitionRunIds: unknown[],
  comments: number[],
): ProgressInput => ({
  run: {
    id: run.id,
    startedAt: date(run.startedAt),
    finishedAt: date(run.finishedAt),
    createdAt: date(run.createdAt) as Date,
  },
  workProductRunIds: new Set(workProductRunIds),
  transitionRunIds: new Set(transitionRunIds),
  agentCommentTimestamps: comments.map((ms) => new Date(ms)),
});
const windowRun = { id: "r1", startedAt: 1000, finishedAt: 2000, createdAt: 500 };
const PROGRESS_EMPTY = progressCase(windowRun, [], [], []);
const PROGRESS_WITH_COMMENT = progressCase(windowRun, [], [], [1500]);
const GATE_INPUT = { issue: { originKind: "x", title: "create report" } };

describe("heartbeat-core s2b Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_HEARTBEAT_CORE_BIN is unset", () => {
    expect(resetTriplet({})).toEqual({ has: false, should: false, reason: null });
    expect(resetTriplet({ forceFreshSession: true })).toEqual({
      has: false,
      should: true,
      reason: "forceFreshSession was requested",
    });
    expect(describeSessionResetReason({ wakeReason: "mission_owner_planning_issue_created" })).toBeNull();
    expect(describeSessionResetReason({ wakeReason: "issue_assigned" })).toBe("wake reason is issue_assigned");
    expect(gateCall({ issue: { originKind: "mission_main_executor_plan" } })).toBe(false);
    expect(gateCall({ issue: { originKind: "x", title: "보고서 작성" } })).toBe(true);
    expect(resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: true })).toBe(true);
    expect(resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: "yes" })).toBeUndefined();
    expect(resolveStepRunRequiresWorkProduct(null)).toBeUndefined();
    expect(hasRunProgressEvidenceViaRust(PROGRESS_WITH_COMMENT)).toBe(true);
    expect(hasRunProgressEvidenceViaRust(PROGRESS_EMPTY)).toBe(false);
  });

  it("canned bin proves the Rust binary is invoked directly", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", cannedBin);
    expect(hasWorkflowQaReworkContract({})).toBe(true);
    expect(shouldResetTaskSessionForWake({})).toBe(true);
    expect(describeSessionResetReason({})).toBe("RUST_ARM");
    expect(gateCall({ issue: { originKind: "x" } })).toBe(true);
    expect(resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: "yes" })).toBe(true);
    expect(hasRunProgressEvidenceViaRust(PROGRESS_EMPTY)).toBe(true);
  });

  it("canned bin routes legit Rust null and absent values as valid results", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", cannedBin);
    expect(describeSessionResetReason({ wakeReason: "issue_assigned null_probe" })).toBeNull();
    expect(shouldResetTaskSessionForWake({ wakeReason: "issue_assigned null_probe" })).toBe(false);
    expect(resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: true, probe: "null_probe" })).toBeUndefined();
  });

  it("explicit PAPERCLIP_HEARTBEAT_CORE_BIN override works", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", rustBin);
    expect(resetTriplet({ forceFreshSession: true })).toEqual({
      has: false,
      should: true,
      reason: "forceFreshSession was requested",
    });
    expect(gateCall(GATE_INPUT)).toBe(true);
    expect(resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: true })).toBe(true);
    expect(hasRunProgressEvidenceViaRust(PROGRESS_EMPTY)).toBe(false);
  });

  it("fails closed on non-JSON stdout instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", garbageBin);
    expect(() => hasWorkflowQaReworkContract({})).toThrow(/bad_json/);
    expect(() => gateCall(GATE_INPUT)).toThrow(/bad_json/);
    expect(() => resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: true })).toThrow(/bad_json/);
    expect(() => hasRunProgressEvidenceViaRust(PROGRESS_EMPTY)).toThrow(/bad_json/);
  });

  it("fails closed on non-zero exit instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", failingBin);
    expect(() => hasWorkflowQaReworkContract({})).toThrow(/boom/);
    expect(() => gateCall(GATE_INPUT)).toThrow(/boom/);
    expect(() => resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: true })).toThrow(/boom/);
    expect(() => hasRunProgressEvidenceViaRust(PROGRESS_EMPTY)).toThrow(/boom/);
  });

  it("fails closed on missing binary path", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", path.join(dir, "does-not-exist"));
    expect(() => hasWorkflowQaReworkContract({})).toThrow(/spawn_error/);
    expect(() => gateCall(GATE_INPUT)).toThrow(/spawn_error/);
    expect(() => resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: true })).toThrow(/spawn_error/);
    expect(() => hasRunProgressEvidenceViaRust(PROGRESS_EMPTY)).toThrow(/spawn_error/);
  });

  it("fails closed on relative env path", () => {
    vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", "relative/paperclip-heartbeat-core");
    expect(() => hasWorkflowQaReworkContract({})).toThrow(/Invalid PAPERCLIP_HEARTBEAT_CORE_BIN/);
    expect(() => gateCall(GATE_INPUT)).toThrow(/Invalid PAPERCLIP_HEARTBEAT_CORE_BIN/);
    expect(() => resolveStepRunRequiresWorkProduct({ graphWorkProductRequired: true }))
      .toThrow(/Invalid PAPERCLIP_HEARTBEAT_CORE_BIN/);
    expect(() => hasRunProgressEvidenceViaRust(PROGRESS_EMPTY)).toThrow(/Invalid PAPERCLIP_HEARTBEAT_CORE_BIN/);
  });
});
