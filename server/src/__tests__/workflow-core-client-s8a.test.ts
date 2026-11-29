import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardReachable } from "../services/workflow/resume/graph.js";
import {
  normalizeWorkflowStepContract,
  normalizeWorkflowStepMachineChecks,
} from "../services/workflow/step-contract.js";
import {
  forwardReachableWithNodeFallback,
  normalizeWorkflowStepContractWithNodeFallback,
  normalizeWorkflowStepMachineChecksWithNodeFallback,
} from "../services/workflow/workflow-core-client-s8a.js";

/**
 * Stage 8A workflow-core Rust SSOT wiring tests.
 * TS fallback was removed; the Rust binary is authoritative and failures fail closed.
 * Input-by-input parity remains in workflow-core-rust-parity-s8a.test.ts.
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
  forward-reachable) echo '{"reachable":["rust-arm"]}' ;;
  normalize-step-contract) echo '{"contract":{"preconditions":["rust-arm"]}}' ;;
  normalize-step-machine-checks) echo '{"machineChecks":[{"kind":"file_exists","path":"rust-arm"}]}' ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/workflow-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "wf-core-s8a-"));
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

const GRAPH = [
  { id: "a", dependencies: [], conditionalDependencies: [] },
  { id: "b", dependencies: ["a"], conditionalDependencies: [{ stepId: "a" }] },
  { id: "c", dependencies: ["b"], conditionalDependencies: [] },
] as never;
const CONTRACT_VALUE = {
  preconditions: ["  a  ", " "],
  machineChecks: [{ kind: "file_exists", path: " p " }, { kind: "nope" }],
};
const CHECKS_VALUE = [
  { kind: "file_exists", path: "p" },
  { kind: "file_glob", dir: "d", glob: "g", minCount: 3 },
  { kind: "nope" },
];

/** [subcommand, bridge call, public service call] — the same input reaches both surfaces. */
const CASES: [string, () => Promise<unknown>, () => unknown][] = [
  ["forward-reachable",
    () => forwardReachableWithNodeFallback(GRAPH, "a"),
    () => forwardReachable(GRAPH, "a")],
  ["normalize-step-contract",
    () => normalizeWorkflowStepContractWithNodeFallback(CONTRACT_VALUE),
    () => normalizeWorkflowStepContract(CONTRACT_VALUE)],
  ["normalize-step-machine-checks",
    () => normalizeWorkflowStepMachineChecksWithNodeFallback(CHECKS_VALUE),
    () => normalizeWorkflowStepMachineChecks(CHECKS_VALUE)],
];

/** Canned responses in CASES order; each differs from the ordinary result and proves Rust execution. */
const CANNED: unknown[] = [
  ["rust-arm"],
  { preconditions: ["rust-arm"] },
  [{ kind: "file_exists", path: "rust-arm" }],
];

async function expectAllCasesToReject(pattern: RegExp): Promise<void> {
  for (const [name, run] of CASES) {
    await expect(run(), name).rejects.toThrow(pattern);
  }
}

describe("workflow-core-client-s8a Rust SSOT wiring", () => {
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

  it("explicit PAPERCLIP_WORKFLOW_CORE_BIN override works on all three subcommands", async () => {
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

  it("fails closed on a missing binary path for all three subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(dir, "does-not-exist"));
    await expectAllCasesToReject(/spawn_error/);
  });

  it("fails closed on a relative env path for all three subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", "relative/paperclip-workflow-core");
    await expectAllCasesToReject(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
  });

  it("fails closed on non-JSON stdout for all three subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", garbageBin);
    await expectAllCasesToReject(/bad_json/);
  });

  it("fails closed on wrong-shape stdout for all three subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    await expectAllCasesToReject(/bad_shape/);
  });

  it("fails closed on non-zero exit for all three subcommands", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", failingBin);
    await expectAllCasesToReject(/boom/);
  });

  it("null contract/checks results remain valid Rust results", async () => {
    for (const bin of ["", rustBin]) {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", bin);
      expect(await normalizeWorkflowStepContractWithNodeFallback(5)).toBeNull();
      expect(await normalizeWorkflowStepMachineChecksWithNodeFallback(5)).toBeUndefined();
    }
  });

  it("semantic errors reject through the strict Rust path", async () => {
    const missingDeps = [{ id: "a" }] as never;
    const dupIds = [
      { id: "a", dependencies: [], conditionalDependencies: [] },
      { id: "a", dependencies: [], conditionalDependencies: [] },
    ] as never;
    const cycled = [
      { id: "a", dependencies: ["b"], conditionalDependencies: [] },
      { id: "b", dependencies: ["a"], conditionalDependencies: [] },
    ] as never;
    for (const nodes of [missingDeps, dupIds, cycled]) {
      await expect(forwardReachableWithNodeFallback(nodes, "a")).rejects.toThrow();
    }
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    for (const nodes of [missingDeps, dupIds, cycled]) {
      await expect(forwardReachableWithNodeFallback(nodes, "a")).rejects.toThrow();
    }
  });
});
