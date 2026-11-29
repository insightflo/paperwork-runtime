import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findRunnableStepsWithNodeFallback,
  findSkippableStepsWithNodeFallback,
  renderToolArgsWithNodeFallback,
  resolveWorkflowCoreBin,
  runWithNodeFallback,
  runWorkflowCoreSubcommand,
  validateDagWithNodeFallback,
  WorkflowCoreUnavailableError,
  type WorkflowStepRunMap,
} from "../services/workflow/workflow-core-client.js";
import type { PredFacts } from "../services/workflow/control-flow/edge-condition.js";
import { validateDag as validateDagNode } from "../services/workflow/dag-validation.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

/**
 * [목적] workflow-core-client strict Rust SSOT wiring 검증.
 *   - PAPERCLIP_WORKFLOW_CORE_BIN 미설정 → workspace Rust binary auto-resolution.
 *   - canned bin → Rust binary 가 직접 호출됨을 rust-arm marker 로 증명.
 *   - missing/relative/bad JSON/bad shape/non-zero exit → TS fallback 없이 fail-closed throw.
 *   결과 패리티는 workflow-core-rust-parity.test.ts 계열이 담당한다(여기서 범위 밖).
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "crates/workflow-core/target/release/paperclip-workflow-core");

const steps: WorkflowStep[] = [
  { id: "s1", name: "s1", agentId: "g1", dependencies: [] },
  { id: "s2", name: "s2", agentId: "g1", dependencies: ["s1"] },
];

let dir: string;
let okBin: string;
let garbageBin: string;
let emptyShapeBin: string;
let semanticBin: string;
let sleepBin: string;
let failingBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/workflow-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "wf-core-client-"));
  okBin = await writeBin("ok", [
    'sub="$1"; cat >/dev/null',
    'case "$sub" in',
    "  validate-dag) echo '{\"valid\":true,\"errors\":[],\"warnings\":[]}' ;;",
    "  runnable-steps) echo '{\"stepIds\":[\"s2\"]}' ;;",
    "  skippable-steps) echo '{\"stepIds\":[\"s2\"]}' ;;",
    "  render-tool-args) echo '{\"args\":{\"k\":\"rendered\"}}' ;;",
    '  *) echo "unknown $sub" >&2; exit 1 ;;',
    "esac",
  ].join("\n"));
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  emptyShapeBin = await writeBin("empty-shape", 'cat >/dev/null; echo "{}"');
  semanticBin = await writeBin(
    "semantic",
    "cat >/dev/null; echo '{\"error\":{\"code\":\"unresolved_child_inputs\",\"token\":\"{$childInputs.rustOnly}\",\"message\":\"rust unresolved\"}}'",
  );
  sleepBin = await writeBin("sleep", "cat >/dev/null; sleep 30");
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom' >&2; exit 1");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", undefined);
  vi.stubEnv("WORKFLOW_CORE_RUST", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("resolveWorkflowCoreBin", () => {
  it("auto-resolves the workspace Rust binary when the env override is unset", () => {
    expect(resolveWorkflowCoreBin()).toBe(rustBin);
    expect(resolveWorkflowCoreBin(undefined)).toBe(rustBin);
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", "");
    expect(resolveWorkflowCoreBin()).toBe(rustBin);
  });

  it("accepts explicit absolute paths and env absolute paths", () => {
    expect(resolveWorkflowCoreBin("  /opt/bin/paperclip-workflow-core  ")).toBe("/opt/bin/paperclip-workflow-core");
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    expect(resolveWorkflowCoreBin()).toBe(rustBin);
  });

  it("throws on relative, whitespace-only, and NUL-containing values", () => {
    for (const invalid of ["bin/relative", "   "]) {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", invalid);
      expect(() => resolveWorkflowCoreBin()).toThrow(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
    }
    expect(() => resolveWorkflowCoreBin("bin/relative")).toThrow(/invalid PAPERCLIP_WORKFLOW_CORE_BIN override/);
    expect(() => resolveWorkflowCoreBin("/opt/bin/pa\0th")).toThrow(/invalid PAPERCLIP_WORKFLOW_CORE_BIN override/);
  });
});

describe("strict Rust execution", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_WORKFLOW_CORE_BIN is unset", async () => {
    expect(await validateDagWithNodeFallback(steps)).toEqual(validateDagNode(steps));
  });

  it("explicit PAPERCLIP_WORKFLOW_CORE_BIN override works", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    expect(await validateDagWithNodeFallback(steps)).toEqual(validateDagNode(steps));
  });

  it("canned bin proves the Rust binary is invoked directly", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", okBin);
    expect(await validateDagWithNodeFallback(steps)).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it("legacy WORKFLOW_CORE_RUST gate flags do not re-enable a TS fallback", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", okBin);
    for (const flag of ["", "0", "yes"]) {
      vi.stubEnv("WORKFLOW_CORE_RUST", flag);
      expect(await validateDagWithNodeFallback(steps)).toEqual({ valid: true, errors: [], warnings: [] });
    }
  });

  it("runWithNodeFallback keeps the compatibility name without invoking its fallback", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", okBin);
    let fallbackCalled = false;
    const result = await runWithNodeFallback<unknown>({
      subcommand: "validate-dag",
      payload: () => ({ steps }),
      fallback: () => {
        fallbackCalled = true;
        return { valid: false, errors: ["ts"], warnings: [] };
      },
      interpret: (response) => response,
    });
    expect(result).toEqual({ valid: true, errors: [], warnings: [] });
    expect(fallbackCalled).toBe(false);
  });
});

describe("fail-closed transport and contract errors", () => {
  it("fails closed on missing binary path", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(dir, "does-not-exist"));
    await expect(validateDagWithNodeFallback(steps)).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkflowCoreUnavailableError && err.message.startsWith("workflow_core_spawn_"),
    );
  });

  it("fails closed on relative or blank non-empty env paths", async () => {
    for (const invalid of ["relative/paperclip-workflow-core", "   "]) {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", invalid);
      await expect(validateDagWithNodeFallback(steps)).rejects.toThrow(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
    }
  });

  it("fails closed on non-zero exit and passes stderr through", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", failingBin);
    await expect(validateDagWithNodeFallback(steps)).rejects.toThrow(/workflow_core_exit_1: boom/);
  });

  it("fails closed on unparsable stdout", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", garbageBin);
    await expect(validateDagWithNodeFallback(steps)).rejects.toThrow(/workflow_core_bad_json/);
  });

  it("fails closed on wrong response shape", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", emptyShapeBin);
    await expect(validateDagWithNodeFallback(steps)).rejects.toThrow(/workflow_core_validate_dag_bad_shape/);
  });
});

describe("semantic error passthrough", () => {
  it("throws unresolved childInputs from Rust without TS fallback", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", semanticBin);
    // 이 인자엔 미해결 토큰이 없다 — rustOnly 토큰이 그대로 던져지는지로 passthrough 를 증명한다.
    await expect(renderToolArgsWithNodeFallback({
      args: "plain",
      runDate: "2026-11-20",
      runId: "r1",
      pathsByStepId: new Map(),
      runMetadata: {},
    })).rejects.toThrowError(/\{\$childInputs\.rustOnly\}/);
  });
});

describe("timeout", () => {
  it("kills a hung helper and rejects as unavailable", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", sleepBin);
    await expect(runWorkflowCoreSubcommand("validate-dag", {}, 150)).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkflowCoreUnavailableError && err.message === "workflow_core_timeout",
    );
  });
});

describe("success path", () => {
  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", okBin);
  });

  it("validateDag returns the helper verdict", async () => {
    expect(await validateDagWithNodeFallback(steps)).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it("findRunnableSteps maps stepIds back to step objects", async () => {
    const stepRunMap = new Map([["s2", { status: "pending", issueId: null }]]) as unknown as WorkflowStepRunMap;
    expect(await findRunnableStepsWithNodeFallback(steps, stepRunMap)).toEqual([steps[1]]);
  });

  it("findSkippableSteps maps stepIds back with eligibleStepIds option", async () => {
    const preds = new Map([
      ["s1", { status: "completed", isQaGate: false, verdict: null, verdictChecked: true } as unknown as PredFacts],
    ]);
    const result = await findSkippableStepsWithNodeFallback(steps, preds, { eligibleStepIds: new Set(["s2"]) });
    expect(result).toEqual([steps[1]]);
  });

  it("renderToolArgs returns rendered args", async () => {
    const args = await renderToolArgsWithNodeFallback({
      args: "{$runDate}",
      runDate: "2026-11-20",
      runId: "r1",
      pathsByStepId: new Map(),
      runMetadata: {},
    });
    expect(args).toEqual({ k: "rendered" });
  });
});
