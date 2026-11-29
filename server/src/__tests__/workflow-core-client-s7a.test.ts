import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectAncestorStepIds,
  collectArtifactReferences,
  findWorkflowToolReferenceErrors,
} from "../services/workflow/step-artifact-references.js";
import {
  isStructuralGateStep,
  readStructuralGateProducerToken,
  sameStructuralGateProducerToken,
} from "../services/workflow/control-flow/structural-gate.js";
import { getStructuralTopologyErrors } from "../services/workflow/control-flow/structural-topology.js";
import { checkStepEligibility } from "../services/workflow/resume/eligibility.js";
import { sortWorkflowStepsByPriority } from "../services/workflow/dag-step-priority.js";
import {
  collectAncestorStepIdsWithNodeFallback,
  collectArtifactReferencesWithNodeFallback,
  checkStepEligibilityWithNodeFallback,
  findWorkflowToolReferenceErrorsWithNodeFallback,
  getStructuralTopologyErrorsWithNodeFallback,
  isStructuralGateStepWithNodeFallback,
  readStructuralGateProducerTokenWithNodeFallback,
  sameStructuralGateProducerTokenWithNodeFallback,
  sortWorkflowStepsByPriorityWithNodeFallback,
} from "../services/workflow/workflow-core-client-s7a.js";

/**
 * Stage 7A/7C workflow-core Rust SSOT wiring tests.
 * TS fallback was removed; the Rust binary is authoritative and failures fail closed.
 * Input-by-input parity remains in workflow-core-rust-parity-s7a.test.ts.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const rustBin = path.join(repoRoot, "crates/workflow-core/target/release/paperclip-workflow-core");

let dir: string;
let cannedBin: string;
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
  artifact-references) echo '{"references":["rust-arm"]}' ;;
  ancestor-step-ids) echo '{"ancestors":["rust-arm"]}' ;;
  tool-reference-errors) echo '{"errors":[{"stepId":"s","referencedStepId":"rust-arm","reason":"not_ancestor"}]}' ;;
  gate-producer-token) echo '{"token":{"producerStepId":"rust-arm","iterationIndex":7,"completedAt":"c"}}' ;;
  same-producer-token) echo '{"same":false}' ;;
  is-structural-gate) echo '{"isGate":false}' ;;
  structural-topology-errors) echo '{"errors":["rust-arm"]}' ;;
  check-step-eligibility) echo '{"blocker":"active_work"}' ;;
  sort-steps-by-priority) echo '{"steps":[{"id":"c"},{"id":"a","executionControls":{"priority":"low"}},{"id":"b","executionControls":{"priority":"critical"}}]}' ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/workflow-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "wf-core-s7a-"));
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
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

const TOKEN = { producerStepId: "p", iterationIndex: 2, completedAt: "t" };
const REF_VALUE = { t: "{$steps.a.workProductPath} {$steps.b.siblingAssetsDir}" };
const GATE_STEP = { id: "g", type: "tool", qaType: "structural", toolNames: ["check"] };
const STEPS = [
  { id: "a" },
  { id: "b", dependencies: ["a"], toolArgs: { in: "{$steps.a.workProductPath}" } },
  { id: "c", dependencies: ["b"], toolArgs: "{$steps.ghost.workProductDir} {$steps.c.workProductPath}" },
];
const TOPO = [
  { id: "p" },
  { id: "g", type: "tool", qaType: "structural", toolNames: ["check"], dependencies: ["p"] },
  { id: "q", type: "qa", dependencies: ["g", "p"] },
];
const HISTORY = {
  stepId: "s1", status: "pending", issueId: "i-1", startedAt: null, executionGeneration: 0,
  hasAttempt: false, hasQueue: false, hasOwner: false, hasExternalResult: false,
  effect: "none", kind: "agent",
} as never;
const PRIORITY_STEPS = [
  { id: "a", executionControls: { priority: "low" } },
  { id: "b", executionControls: { priority: "critical" } },
  { id: "c" },
] as never;

/** [subcommand, bridge call, public service call] — the same input reaches both surfaces. */
const CASES: [string, () => Promise<unknown>, () => unknown][] = [
  ["artifact-references",
    () => collectArtifactReferencesWithNodeFallback(REF_VALUE),
    () => collectArtifactReferences(REF_VALUE)],
  ["ancestor-step-ids",
    () => collectAncestorStepIdsWithNodeFallback("c", STEPS),
    () => collectAncestorStepIds("c", STEPS)],
  ["tool-reference-errors",
    () => findWorkflowToolReferenceErrorsWithNodeFallback(STEPS),
    () => findWorkflowToolReferenceErrors(STEPS)],
  ["gate-producer-token",
    () => readStructuralGateProducerTokenWithNodeFallback({ ...TOKEN, extra: 1 }),
    () => readStructuralGateProducerToken({ ...TOKEN, extra: 1 })],
  ["same-producer-token",
    () => sameStructuralGateProducerTokenWithNodeFallback(TOKEN, { ...TOKEN }),
    () => sameStructuralGateProducerToken(TOKEN, { ...TOKEN })],
  ["is-structural-gate",
    () => isStructuralGateStepWithNodeFallback(GATE_STEP),
    () => isStructuralGateStep(GATE_STEP)],
  ["structural-topology-errors",
    () => getStructuralTopologyErrorsWithNodeFallback(TOPO),
    () => getStructuralTopologyErrors(TOPO)],
  ["check-step-eligibility",
    () => checkStepEligibilityWithNodeFallback(HISTORY),
    () => checkStepEligibility(HISTORY)],
  ["sort-steps-by-priority",
    () => sortWorkflowStepsByPriorityWithNodeFallback(PRIORITY_STEPS),
    () => sortWorkflowStepsByPriority(PRIORITY_STEPS)],
];

/** Canned responses in CASES order; each differs from the ordinary result and proves Rust execution. */
const CANNED: unknown[] = [
  new Set(["rust-arm"]),
  new Set(["rust-arm"]),
  [{ stepId: "s", referencedStepId: "rust-arm", reason: "not_ancestor" }],
  { producerStepId: "rust-arm", iterationIndex: 7, completedAt: "c" },
  false,
  false,
  ["rust-arm"],
  "active_work",
  [PRIORITY_STEPS[2], PRIORITY_STEPS[0], PRIORITY_STEPS[1]],
];

async function expectAllCasesToReject(pattern: RegExp): Promise<void> {
  for (const [name, run] of CASES) {
    await expect(run(), name).rejects.toThrow(pattern);
  }
}

describe("workflow-core-client-s7a Rust SSOT wiring", () => {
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

  it("explicit PAPERCLIP_WORKFLOW_CORE_BIN override works on all nine subcommands", async () => {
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

  it("fails closed on a missing binary path for all nine subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(dir, "does-not-exist"));
    await expectAllCasesToReject(/spawn_error/);
  });

  it("fails closed on a relative env path for all nine subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", "relative/paperclip-workflow-core");
    await expectAllCasesToReject(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
  });

  it("fails closed on non-JSON stdout for all nine subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", garbageBin);
    await expectAllCasesToReject(/bad_json/);
  });

  it("fails closed on wrong-shape stdout for all nine subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    await expectAllCasesToReject(/bad_shape/);
  });

  it("fails closed on non-zero exit for all nine subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", failingBin);
    await expectAllCasesToReject(/boom/);
  });

  it("semantic errors reject through the strict Rust path", async () => {
    const badSteps = [{ id: "s", dependencies: 5 }] as never;
    await expect(collectAncestorStepIdsWithNodeFallback("s", badSteps)).rejects.toThrow();
    await expect(checkStepEligibilityWithNodeFallback(null as never)).rejects.toThrow();
    await expect(sortWorkflowStepsByPriorityWithNodeFallback(5 as never)).rejects.toThrow();
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    await expect(collectAncestorStepIdsWithNodeFallback("s", badSteps)).rejects.toThrow();
    await expect(checkStepEligibilityWithNodeFallback(null as never)).rejects.toThrow();
    await expect(sortWorkflowStepsByPriorityWithNodeFallback(5 as never)).rejects.toThrow();
  });

  it("valid null producer tokens remain valid Rust results", async () => {
    expect(await readStructuralGateProducerTokenWithNodeFallback(null)).toBeNull();
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    expect(await readStructuralGateProducerTokenWithNodeFallback(null)).toBeNull();
  });

  it("sort-steps-by-priority remaps Rust items back to the original step objects", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    const sorted = await sortWorkflowStepsByPriorityWithNodeFallback(PRIORITY_STEPS);
    // JSON 왕복 후에도 호출자 객체 identity 유지.
    expect(sorted[0]).toBe(PRIORITY_STEPS[2]);
  });
});
