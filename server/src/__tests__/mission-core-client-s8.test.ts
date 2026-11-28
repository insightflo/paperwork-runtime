import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildDeliveryVerificationCriteriaWithNodeFallback,
  formatMissionPlanUnitContractLinesWithNodeFallback,
  isMissionExecutionLiaisonAgentWithNodeFallback,
  resolveHermesOpsModeWithNodeFallback,
  synthesizeDeliveryVerificationGateStepWithNodeFallback,
  validateDeclaredStructuralPlanWithNodeFallback,
} from "../services/missions/mission-core-client-s8.js";

/**
 * [목적] mission-core-client-s8 strict Rust SSOT wiring 검증.
 *   - PAPERCLIP_MISSION_CORE_BIN 미설정 → workspace Rust binary auto-resolution.
 *   - canned bin → Rust binary 가 직접 호출됨을 rust-arm marker 로 증명.
 *   - missing/relative/bad JSON/bad shape/non-zero exit → TS fallback 없이 fail-closed throw.
 *   입력별 전수 패리티는 mission-core-*-parity.test.ts 계열이 담당한다(범위 밖).
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "crates/mission-core/target/release/paperclip-mission-core");

let dir: string;
let cannedBin: string;
let garbageBin: string;
let wrongShapeBin: string;
let failingBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

const CANNED_SCRIPT = `cat >/dev/null
case "$1" in
  is-liaison-agent) echo 'true' ;;
  resolve-hermes-ops-mode) echo '"admin"' ;;
  validate-declared-structural-plan) echo '["rust-arm"]' ;;
  delivery-build-criteria) echo '"Delivery Verification: rust-arm"' ;;
  delivery-synthesize-gate-step) echo '{"id":"delivery-verification-gate","name":"rust-arm","qaType":"delivery","graphWorkProductRequired":false,"description":"rust-arm"}' ;;
  plan-unit-contract-lines) echo '["rust-arm"]' ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/mission-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "mission-core-s8-"));
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  wrongShapeBin = await writeBin("wrong-shape", 'cat >/dev/null; echo "{}"');
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom semantic' >&2; exit 1");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", undefined);
  vi.stubEnv("MISSION_CORE_RUST", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const NON_LIAISON = { name: "n", adapterType: "claude_local", runtimeConfig: {} };
const LIAISON_ADMIN = {
  name: "Hermes Ops Manager",
  adapterType: "hermes_local",
  runtimeConfig: { hermesOpsMode: "admin" },
};
const PLAN_UNITS = [
  { id: "p" },
  { id: "g", type: "tool", qaType: "structural", toolName: "v", dependencies: ["p"] },
];
const INVALID_PLAN_UNITS = [
  { id: "p" },
  { id: "g", type: "tool", qaType: "structural", toolName: "v", dependencies: [] },
];
const GATE_INPUT = { agentId: "qa-bot", dependencyStepIds: ["d1", "d2"] };
const UNIT = { expectedOutput: "out", acceptanceCriteria: ["a", "b"], evidenceRequired: "ev" };

/** [서브커맨드, 브리지 호출, canned 응답] — Rust 팔 실행을 증명하는 고정 marker. */
const CANNED_CASES: [string, () => Promise<unknown>, unknown][] = [
  ["is-liaison-agent", () => isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON), true],
  ["resolve-hermes-ops-mode", () => resolveHermesOpsModeWithNodeFallback(NON_LIAISON), "admin"],
  ["validate-declared-structural-plan", () => validateDeclaredStructuralPlanWithNodeFallback(PLAN_UNITS), ["rust-arm"]],
  ["delivery-build-criteria", () => buildDeliveryVerificationCriteriaWithNodeFallback(), "Delivery Verification: rust-arm"],
  ["delivery-synthesize-gate-step", () => synthesizeDeliveryVerificationGateStepWithNodeFallback(GATE_INPUT), {
    id: "delivery-verification-gate", name: "rust-arm", qaType: "delivery",
    graphWorkProductRequired: false, description: "rust-arm",
  }],
  ["plan-unit-contract-lines", () => formatMissionPlanUnitContractLinesWithNodeFallback(UNIT), ["rust-arm"]],
];

describe("mission-core-client-s8 strict Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_MISSION_CORE_BIN is unset", async () => {
    expect(await isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON)).toBe(false);
    expect(await isMissionExecutionLiaisonAgentWithNodeFallback(LIAISON_ADMIN)).toBe(true);
    expect(await resolveHermesOpsModeWithNodeFallback(NON_LIAISON)).toBe("advisor");
    expect(await resolveHermesOpsModeWithNodeFallback(LIAISON_ADMIN)).toBe("admin");
    expect(await validateDeclaredStructuralPlanWithNodeFallback(PLAN_UNITS)).toEqual([]);
    expect(await validateDeclaredStructuralPlanWithNodeFallback(INVALID_PLAN_UNITS))
      .toEqual(["Structural gate \"g\" must depend on exactly one non-gate producer, got 0."]);

    const criteria = await buildDeliveryVerificationCriteriaWithNodeFallback();
    expect(criteria).toContain("Delivery Verification: the deliverable must be reachable at the final destination");
    expect(criteria).toContain("- 404, missing link, stale page, empty content, wrong artifact, missing object, or adjacent-surface-only evidence => REQUEST_CHANGES.");

    const gate = await synthesizeDeliveryVerificationGateStepWithNodeFallback(GATE_INPUT);
    expect(gate).toEqual({
      id: "delivery-verification-gate",
      name: "[Delivery Verification] Public destination readback",
      agentId: "qa-bot",
      qaType: "delivery",
      dependencies: ["d1", "d2"],
      graphWorkProductRequired: false,
      description: expect.stringContaining("Delivery Verification Gate. Verify the deliverable actually reached the final destination"),
    });
    expect(gate.description).toContain("Submit the official verdict via the Workflow API");
    expect(await formatMissionPlanUnitContractLinesWithNodeFallback(UNIT)).toEqual([
      "Expected output: out",
      "Acceptance criteria: a; b",
      "Evidence required: ev",
    ]);
  });

  it("explicit PAPERCLIP_MISSION_CORE_BIN override works", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", rustBin);
    expect(await isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON)).toBe(false);
  });

  it("canned bin proves the Rust binary is invoked directly", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", cannedBin);
    for (const [name, run, expected] of CANNED_CASES) {
      expect(await run(), name).toEqual(expected);
    }
  });

  it("legacy MISSION_CORE_RUST gate flags do not re-enable a TS fallback", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", cannedBin);
    for (const flag of ["", "0", "yes"]) {
      vi.stubEnv("MISSION_CORE_RUST", flag);
      expect(await isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON)).toBe(true);
    }
  });

  it("fails closed on non-JSON stdout instead of falling back to TS", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", garbageBin);
    await expect(isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON))
      .rejects.toThrow(/bad_json \(is-liaison-agent\)/);
    await expect(buildDeliveryVerificationCriteriaWithNodeFallback())
      .rejects.toThrow(/bad_json \(delivery-build-criteria\)/);
  });

  it("fails closed on wrong response shape instead of falling back to TS", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", wrongShapeBin);
    await expect(isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON))
      .rejects.toThrow(/bad_shape \(is-liaison-agent\)/);
    await expect(validateDeclaredStructuralPlanWithNodeFallback(PLAN_UNITS))
      .rejects.toThrow(/bad_shape \(validate-declared-structural-plan\)/);
  });

  it("fails closed on non-zero exit and passes stderr through", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", failingBin);
    await expect(isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON))
      .rejects.toThrowError("boom semantic");
  });

  it("fails closed on missing binary path", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", path.join(dir, "does-not-exist"));
    await expect(isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON))
      .rejects.toThrow(/spawn_error \(is-liaison-agent\)/);
  });

  it("fails closed on relative or blank non-empty env paths", async () => {
    for (const invalid of ["relative/paperclip-mission-core", "   "]) {
      vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", invalid);
      await expect(isMissionExecutionLiaisonAgentWithNodeFallback(NON_LIAISON))
        .rejects.toThrow(/Invalid PAPERCLIP_MISSION_CORE_BIN/);
    }
  });

  it("real bin semantic errors surface the Rust error message", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", rustBin);
    await expect(isMissionExecutionLiaisonAgentWithNodeFallback(null as never))
      .rejects.toThrowError("Cannot read properties of null (reading 'adapterType')");
    await expect(resolveHermesOpsModeWithNodeFallback(null as never))
      .rejects.toThrowError("Cannot read properties of null (reading 'runtimeConfig')");
    await expect(validateDeclaredStructuralPlanWithNodeFallback(null as never))
      .rejects.toThrowError("Cannot read properties of null (reading 'filter')");
    await expect(synthesizeDeliveryVerificationGateStepWithNodeFallback(null as never))
      .rejects.toThrowError("Cannot read properties of null (reading 'agentId')");
    await expect(formatMissionPlanUnitContractLinesWithNodeFallback(null as never))
      .rejects.toThrowError("Cannot read properties of null (reading 'expectedOutput')");
  });
});
