import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyRunInputDerivations,
  extractYoutubeVideoId,
  validateRunInputDeclarations,
} from "../services/workflow/run-input-derivations.js";
import {
  findWorkflowDefinitionStepWarnings,
  summarizeDefinitionStepWarnings,
  validateWorkflowDefinitionSteps,
} from "../services/workflow/definition-step-validation.js";
import {
  applyRunInputDerivationsWithNodeFallback,
  extractYoutubeVideoIdWithNodeFallback,
  findWorkflowDefinitionStepWarningsWithNodeFallback,
  summarizeDefinitionStepWarningsWithNodeFallback,
  validateRunInputDeclarationsWithNodeFallback,
  validateWorkflowDefinitionStepsWithNodeFallback,
} from "../services/workflow/workflow-core-client-s8c.js";

/**
 * Stage 8C workflow-core Rust SSOT wiring tests.
 * TS fallback was removed; the Rust binary is authoritative and failures fail closed.
 * Input-by-input parity remains in workflow-core-rust-parity-s8c.test.ts.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const rustBin = path.join(repoRoot, "crates/workflow-core/target/release/paperclip-workflow-core");

let dir: string;
let cannedBin: string;
let errArmBin: string;
let wrongShapeBin: string;
let garbageBin: string;
let failingBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

const CANNED_SCRIPT = `cat >/dev/null
case "$1" in
  extract-youtube-video-id) echo '{"videoId":"rust-arm-id"}' ;;
  validate-run-input-declarations) echo '{"ok":true}' ;;
  apply-run-input-derivations) echo '{"status":"ok","metadata":{"u":"rust-arm"}}' ;;
  validate-definition-steps) echo '{"ok":true}' ;;
  definition-step-warnings) echo '{"warnings":[{"kind":"workproduct_selector_missing","stepId":"s","referencedStepId":"rust-arm","message":"m"}]}' ;;
  summarize-step-warnings) echo '{"summary":[{"kind":"workproduct_selector_missing","stepId":"s","referencedStepId":"rust-arm"}]}' ;;
esac`;

const ERR_ARM_SCRIPT = `cat >/dev/null
case "$1" in
  apply-run-input-derivations) echo '{"status":"error","key":"k","message":"m"}' ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/workflow-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "wf-core-s8c-"));
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  errArmBin = await writeBin("err-arm", ERR_ARM_SCRIPT);
  wrongShapeBin = await writeBin("wrong-shape", 'cat >/dev/null; echo "{}"');
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom' >&2; exit 1");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const V = "ABCDEFGHIJK";
const YT_VALUE = `see https://youtu.be/${V}?t=1`;
const RUN_INPUTS = [
  { key: "u" },
  { key: "v", deriveFrom: { input: "u", extract: "youtubeVideoId" } },
] as never;
const METADATA = { u: `youtu.be/${V}` };
const DEF_STEPS = [
  { id: "a" },
  { id: "b", dependencies: ["a"], toolArgs: "{$steps.a.workProductPath}" },
] as never;
const WARN_STEPS = [
  { id: "p" },
  { id: "c", dependencies: ["p"], toolArgs: "{$steps.p.workProductPath}" },
] as never; // c 는 p 참조 + workProductSelectors 부재 → 경고 1건
const WARNINGS = [
  { kind: "workproduct_selector_missing", stepId: "c", referencedStepId: "p", message: "m" },
] as never;

/** [subcommand, bridge call, public service call] — the same input reaches both surfaces. */
const CASES: [string, () => Promise<unknown>, () => unknown][] = [
  ["extract-youtube-video-id",
    () => extractYoutubeVideoIdWithNodeFallback(YT_VALUE),
    () => extractYoutubeVideoId(YT_VALUE)],
  ["validate-run-input-declarations",
    () => validateRunInputDeclarationsWithNodeFallback(RUN_INPUTS),
    () => validateRunInputDeclarations(RUN_INPUTS)],
  ["apply-run-input-derivations",
    () => applyRunInputDerivationsWithNodeFallback(RUN_INPUTS, METADATA),
    () => applyRunInputDerivations(RUN_INPUTS, METADATA)],
  ["validate-definition-steps",
    () => validateWorkflowDefinitionStepsWithNodeFallback(DEF_STEPS),
    () => validateWorkflowDefinitionSteps(DEF_STEPS)],
  ["definition-step-warnings",
    () => findWorkflowDefinitionStepWarningsWithNodeFallback(WARN_STEPS),
    () => findWorkflowDefinitionStepWarnings(WARN_STEPS)],
  ["summarize-step-warnings",
    () => summarizeDefinitionStepWarningsWithNodeFallback(WARNINGS),
    () => summarizeDefinitionStepWarnings(WARNINGS)],
];

/** Canned responses in CASES order; differing marker values prove Rust execution. */
const CANNED: unknown[] = [
  "rust-arm-id",
  undefined,
  { status: "ok", metadata: { u: "rust-arm" } },
  undefined,
  [{ kind: "workproduct_selector_missing", stepId: "s", referencedStepId: "rust-arm", message: "m" }],
  [{ kind: "workproduct_selector_missing", stepId: "s", referencedStepId: "rust-arm" }],
];

async function expectAllCasesToReject(pattern: RegExp): Promise<void> {
  for (const [name, run] of CASES) {
    await expect(run(), name).rejects.toThrow(pattern);
  }
}

describe("workflow-core-client-s8c Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_WORKFLOW_CORE_BIN is unset", async () => {
    for (const [name, run, service] of CASES) {
      expect(await run(), name).toEqual(service());
    }
  });

  it("ignores the legacy WORKFLOW_CORE_RUST gate and still invokes Rust", async () => {
    vi.stubEnv("WORKFLOW_CORE_RUST", "0");
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    for (const [index, [name, run]] of CASES.entries()) {
      expect(await run(), name).toEqual(CANNED[index]);
    }
  });

  it("explicit PAPERCLIP_WORKFLOW_CORE_BIN override works on all six subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    for (const [name, run, service] of CASES) {
      expect(await run(), name).toEqual(service());
    }
  });

  it("canned Rust output is returned verbatim", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    for (const [index, [name, run]] of CASES.entries()) {
      expect(await run(), name).toEqual(CANNED[index]);
    }
  });

  it("canned error arm maps to the derivation error shape", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", errArmBin);
    expect(await applyRunInputDerivationsWithNodeFallback(RUN_INPUTS, METADATA))
      .toEqual({ status: "error", key: "k", message: "m" });
  });

  it("a valid null YouTube extraction remains a valid Rust result", async () => {
    expect(await extractYoutubeVideoIdWithNodeFallback("no video token here")).toBeNull();
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    expect(await extractYoutubeVideoIdWithNodeFallback("no video token here")).toBeNull();
  });

  it("fails closed on a missing binary path for all six subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(dir, "does-not-exist"));
    await expectAllCasesToReject(/spawn_error/);
  });

  it("fails closed on a relative env path for all six subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", "relative/paperclip-workflow-core");
    await expectAllCasesToReject(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
  });

  it("fails closed on non-JSON stdout for all six subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", garbageBin);
    await expectAllCasesToReject(/bad_json/);
  });

  it("fails closed on wrong-shape stdout for all six subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    await expectAllCasesToReject(/bad_shape/);
  });

  it("fails closed on non-zero exit for all six subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", failingBin);
    await expectAllCasesToReject(/boom/);
  });

  it("semantic errors reject through the strict Rust path", async () => {
    const rejecting = [
      () => extractYoutubeVideoIdWithNodeFallback(null as never),
      () => validateRunInputDeclarationsWithNodeFallback([{ key: "a-b" }] as never),
      () => applyRunInputDerivationsWithNodeFallback(5 as never, {}),
      () => validateWorkflowDefinitionStepsWithNodeFallback([{ id: "a" }, { id: "a" }] as never),
      () => findWorkflowDefinitionStepWarningsWithNodeFallback([null] as never),
      () => summarizeDefinitionStepWarningsWithNodeFallback([null] as never),
    ];
    for (const run of rejecting) {
      await expect(run()).rejects.toThrow();
    }
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    for (const run of rejecting) {
      await expect(run()).rejects.toThrow();
    }
  });
});
