import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyStepActivation,
  type EdgeBearingStep,
  type PredFacts,
  type StepActivation,
} from "../services/workflow/control-flow/edge-condition.js";
import { activateStepsWithNodeFallback } from "../services/workflow/workflow-core-client-s5.js";

/**
 * [목적] Stage 5 workflow-core-client-s5 strict Rust SSOT wiring 검증.
 *   - PAPERCLIP_WORKFLOW_CORE_BIN 미설정 → workspace Rust binary auto-resolution.
 *   - canned bin → Rust binary 가 직접 호출됨을 rust-arm marker 로 증명.
 *   - missing/relative/bad JSON/bad shape/non-zero exit → TS fallback 없이 fail-closed throw.
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "crates/workflow-core/target/release/paperclip-workflow-core");

// entry(no edges) / ok(completed pred) / wait(pending pred) / skip(failed pred, success edge)
// rescue(failure edge 재발화) / backedge(back-edge 는 forward gate 제외)
// drwait(completed+dispatchReady=false → waiting) / closed(failed+dr=false+채널 closed → skippable)
const steps: EdgeBearingStep[] = [
  { id: "entry", dependencies: [] },
  { id: "ok", dependencies: ["a"] },
  { id: "wait", dependencies: ["b"] },
  { id: "skip", dependencies: ["c"] },
  { id: "rescue", conditionalDependencies: [{ stepId: "c", when: "failure" }] },
  {
    id: "backedge",
    dependencies: ["a"],
    conditionalDependencies: [{ stepId: "d", when: "qa_request_changes", isBackEdge: true }],
  },
  { id: "drwait", dependencies: ["e"] },
  { id: "closed", dependencies: ["f"] },
];

const preds = new Map<string, PredFacts>([
  ["a", { status: "completed", isQaGate: false, verdict: null }],
  ["b", { status: "pending", isQaGate: false, verdict: null }],
  ["c", { status: "failed", isQaGate: false, verdict: null }],
  ["d", { status: "pending", isQaGate: true, verdict: null }],
  ["e", { status: "completed", isQaGate: false, verdict: null, dispatchReady: false }],
  ["f", {
    status: "failed", isQaGate: false, verdict: null,
    dispatchReady: false, failureRecoveryChannel: "closed",
  }],
]);

let dir: string;
let cannedBin: string;
let wrongShapeBin: string;
let badItemBin: string;
let garbageBin: string;
let failingBin: string;
let missingBin: string;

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
  dir = await mkdtemp(path.join(tmpdir(), "wf-core-s5-"));
  const cannedActivations = steps.map((step) => ({
    stepId: step.id,
    runnable: false,
    skippable: true,
    waiting: true,
  }));
  cannedBin = await writeBin("canned", `cat >/dev/null; echo '${JSON.stringify({ activations: cannedActivations })}'`);
  wrongShapeBin = await writeBin("wrong-shape", 'cat >/dev/null; echo "{}"');
  // 개수는 맞지만 stepId echo 가 어긋난 8개 — bad_item 판정(bad_shape 와 키가 다르다).
  badItemBin = await writeBin("bad-item",
    'cat >/dev/null; echo \'{"activations":['
    + '{"stepId":"WRONG","runnable":true,"skippable":false,"waiting":false},'.repeat(7)
    + '{"stepId":"WRONG","runnable":true,"skippable":false,"waiting":false}]}\'');
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom' >&2; exit 1");
  missingBin = path.join(dir, "does-not-exist");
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

function expectedMap(): Map<string, StepActivation> {
  return new Map(steps.map((step): [string, StepActivation] => [step.id, classifyStepActivation(step, preds)]));
}

describe("activateStepsWithNodeFallback", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_WORKFLOW_CORE_BIN is unset", async () => {
    const rustArm = await activateStepsWithNodeFallback(steps, preds);
    expect(rustArm).toEqual(expectedMap());
    expect([...rustArm.values()].map((a) => [a.runnable, a.skippable, a.waiting])).toEqual([
      [true, false, false], // entry
      [true, false, false], // ok
      [false, false, true], // wait
      [false, true, false], // skip
      [true, false, false], // rescue
      [true, false, false], // backedge
      [false, false, true], // drwait
      [false, true, false], // closed
    ]);
  });

  it("explicit PAPERCLIP_WORKFLOW_CORE_BIN override works", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    expect(await activateStepsWithNodeFallback(steps, preds)).toEqual(expectedMap());
  });

  it("canned bin proves the Rust binary is invoked directly", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    const canned = { runnable: false, skippable: true, waiting: true };
    expect(await activateStepsWithNodeFallback(steps, preds))
      .toEqual(new Map(steps.map((step): [string, StepActivation] => [step.id, canned])));
    expect(await activateStepsWithNodeFallback(steps, preds)).not.toEqual(expectedMap());
  });

  it("legacy WORKFLOW_CORE_RUST gate flags do not re-enable a TS fallback", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    const canned = { runnable: false, skippable: true, waiting: true };
    for (const flag of ["", "0", "yes"]) {
      vi.stubEnv("WORKFLOW_CORE_RUST", flag);
      expect(await activateStepsWithNodeFallback(steps, preds))
        .toEqual(new Map(steps.map((step): [string, StepActivation] => [step.id, canned])));
    }
  });

  it("matches the direct classifier for a qa_request_changes back-edge verdict set", async () => {
    const qaPreds = new Map<string, PredFacts>(preds);
    qaPreds.set("d", { status: "failed", isQaGate: true, verdict: "request_changes", verdictChecked: true });
    const backEdgeStep: EdgeBearingStep[] = [{
      id: "rework",
      conditionalDependencies: [{ stepId: "d", when: "qa_request_changes" }],
    }];
    const expected = new Map(backEdgeStep.map((step): [string, StepActivation] => [step.id, classifyStepActivation(step, qaPreds)]));
    const rustArm = await activateStepsWithNodeFallback(backEdgeStep, qaPreds);
    expect(rustArm).toEqual(expected);
    expect(rustArm.get("rework")).toEqual({ runnable: true, skippable: false, waiting: false });
  });

  it("empty batch returns an empty map without spawning", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    expect(await activateStepsWithNodeFallback([], preds)).toEqual(new Map());
  });

  it("fails closed on wrong response shape and stepId echo mismatches", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    await expect(activateStepsWithNodeFallback(steps, preds))
      .rejects.toThrow(/\[workflow-core\] bad_shape \(activate\)/);
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", badItemBin);
    await expect(activateStepsWithNodeFallback(steps, preds))
      .rejects.toThrow(/\[workflow-core\] bad_shape \(activate\)/);
  });

  it("fails closed on non-JSON stdout", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", garbageBin);
    await expect(activateStepsWithNodeFallback(steps, preds)).rejects.toThrow(/\[workflow-core\] bad_json \(activate\)/);
  });

  it("fails closed on non-zero exit and passes stderr through", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", failingBin);
    await expect(activateStepsWithNodeFallback(steps, preds)).rejects.toThrow(/boom/);
  });

  it("fails closed on missing binary path", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", missingBin);
    await expect(activateStepsWithNodeFallback(steps, preds)).rejects.toThrow(/\[workflow-core\] spawn_error \(activate\)/);
  });

  it("fails closed on relative or blank non-empty env paths", async () => {
    for (const invalid of ["relative/paperclip-workflow-core", "   "]) {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", invalid);
      await expect(activateStepsWithNodeFallback(steps, preds)).rejects.toThrow(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
    }
  });
});
