import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCanonicalMissionRevisionDeltaWithNodeFallback,
  extractMissionQualityContractWithNodeFallback,
  isMissionPlanUnitMaterializedWithNodeFallback,
  normalizeMissionPlanDependencyGraphWithNodeFallback,
  parseMissionRevisionReusePlanRecordWithNodeFallback,
  remapCanonicalDependenciesToStepIdsWithNodeFallback,
  renderMissionQualityContractSectionWithNodeFallback,
  resolveMissionRevisionReuseClosureWithNodeFallback,
} from "../services/missions/mission-core-client.js";

/**
 * [목적] mission-core strict Rust SSOT wiring 검증.
 *   - PAPERCLIP_MISSION_CORE_BIN 미설정 → workspace Rust binary auto-resolution.
 *   - canned bin → Rust binary 가 직접 호출됨을 rust-arm marker 로 증명.
 *   - missing/relative/bad JSON/bad shape/non-zero exit → TS fallback 없이 fail-closed throw.
 *   전수 패리티는 mission-core-*-parity.test.ts 계열이 담당한다(여기서 범위 밖).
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

const CANNED_QUALITY = {
  purpose: "rust-arm",
  targetUser: "rust-arm",
  useCase: "rust-arm",
  mustDeliver: [],
  failureCriteria: [],
  evaluationAxes: [],
  hardStopRules: [],
  underspecified: false,
  clarifyNote: null,
  signals: { beginnerFacing: false, actionableReport: false, deepResearch: false, publishHtml: false },
};
const CANNED_REUSE = {
  schemaVersion: "mission-revision-reuse.v1",
  sourceWorkflowRunId: "rust-arm",
  roots: ["s1"],
  closureUnitIds: ["s1"],
};
const CANNED_SCRIPT = `cat >/dev/null
case "$1" in
  normalize-dependency-graph) echo '{"ok":false,"diagnostics":[{"code":"rust-arm","message":"rust-arm"}]}' ;;
  is-unit-materialized) echo 'false' ;;
  remap-to-step-ids) echo '[["rust-arm"]]' ;;
  extract-quality-contract) echo '${JSON.stringify(CANNED_QUALITY)}' ;;
  render-quality-contract-section) echo '["rust-arm"]' ;;
  parse-reuse-plan-record) echo '${JSON.stringify(CANNED_REUSE)}' ;;
  resolve-reuse-closure) echo '{"ok":true,"closure":["rust-arm"]}' ;;
  build-canonical-revision-delta) echo '{"rustArm":true}' ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(
    cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/mission-core/Cargo.toml")],
    { stdio: "inherit" },
  );
  dir = await mkdtemp(path.join(tmpdir(), "mission-core-client-"));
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

const units = [
  { id: "a", unitId: "legacy-a" },
  { id: "b", dependsOn: ["legacy-a"] },
  { id: "o", kind: "oversight" },
];
const normalizedUnits = [
  { id: "a", unitId: "legacy-a", dependencies: [] },
  { id: "b", dependencies: ["a"] },
  { id: "o", kind: "oversight", dependencies: [] },
];

describe("mission-core strict Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_MISSION_CORE_BIN is unset", async () => {
    expect(await normalizeMissionPlanDependencyGraphWithNodeFallback(units)).toEqual({
      ok: true,
      graph: {
        units: normalizedUnits,
        draftSteps: [],
        dependencyIndex: [[], [0], []],
        materializedUnits: normalizedUnits.slice(0, 2),
        materializedDependencyIndex: [[], [0]],
      },
    });
    expect(await isMissionPlanUnitMaterializedWithNodeFallback(units[2]!)).toBe(false);
    expect(await isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" })).toBe(true);
    expect(await remapCanonicalDependenciesToStepIdsWithNodeFallback(
      normalizedUnits.slice(0, 2),
      ["s1", "s2"],
    )).toEqual([[], ["s1"]]);
  });

  it("keeps the quality-contract behavior on the auto-resolved Rust arm", async () => {
    const input = { missionGoal: "Write a guide", qualitySignals: { beginnerFacing: true } };
    const contract = await extractMissionQualityContractWithNodeFallback(input);
    expect(contract).toEqual({
      purpose: "Write a guide",
      targetUser: "non-expert / beginner",
      useCase: "(unspecified use case)",
      mustDeliver: ["A deliverable the intended audience can understand and use for the mission's stated decision or action."],
      failureCriteria: ["Well-structured but a non-expert still cannot understand it or judge what to do next."],
      evaluationAxes: ["intentFidelity", "outcomeUsefulness", "executionFeasibility", "verificationStrength", "integrationCompleteness"],
      hardStopRules: ["Beginner-facing artifact but the plan has no audience-appropriate comprehension or usability criterion tied to the requested outcome — REQUEST_CHANGES."],
      signals: { beginnerFacing: true, actionableReport: false, deepResearch: false, publishHtml: false },
      underspecified: false,
      clarifyNote: null,
    });
    expect(await renderMissionQualityContractSectionWithNodeFallback(contract)).toEqual([
      "## Mission quality contract",
      "",
      "- purpose: Write a guide",
      "- target user: non-expert / beginner",
      "- use case: (unspecified use case)",
      "- must deliver:",
      "  - A deliverable the intended audience can understand and use for the mission's stated decision or action.",
      "- failure criteria:",
      "  - Well-structured but a non-expert still cannot understand it or judge what to do next.",
      "- evaluation axes: intentFidelity, outcomeUsefulness, executionFeasibility, verificationStrength, integrationCompleteness",
      "- hard-stop rules (judge against this; REQUEST_CHANGES if clearly violated):",
      "  - Beginner-facing artifact but the plan has no audience-appropriate comprehension or usability criterion tied to the requested outcome — REQUEST_CHANGES.",
      "",
    ]);
  });

  it("keeps the revision-reuse behavior on the auto-resolved Rust arm", async () => {
    const refs = { revisionReusePlan: {
      schemaVersion: "mission-revision-reuse.v1", sourceWorkflowRunId: "run-1",
      roots: ["s3"], closureUnitIds: ["s1", "s2", "s3"] } };
    expect(await parseMissionRevisionReusePlanRecordWithNodeFallback(refs)).toEqual(refs.revisionReusePlan);
    expect(await parseMissionRevisionReusePlanRecordWithNodeFallback({ revisionReusePlan: { schemaVersion: "bad" } })).toBeNull();
    const steps = [
      { id: "s1", name: "a", agentId: "g", dependencies: [] },
      { id: "s2", name: "b", agentId: "g", dependencies: ["s1"] },
      { id: "s3", name: "c", agentId: "g", dependencies: ["s2"] },
    ];
    expect(await resolveMissionRevisionReuseClosureWithNodeFallback(steps, ["s3"]))
      .toEqual({ ok: true, closure: ["s1", "s2", "s3"] });
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const delta = {
      schemaVersion: "mission-revision-delta.v1", sourceWorkflowRunId: uuid,
      base: { workflowDefinitionId: uuid, snapshotHash: "a".repeat(64) },
      units: [{ unitId: "s3", operation: "reuse", sourceStepId: "s3" }],
    };
    expect(await buildCanonicalMissionRevisionDeltaWithNodeFallback(delta, ["s1", "s3"])).toEqual({
      ...delta,
      units: [
        { unitId: "s3", operation: "reuse", sourceStepId: "s3" },
        { unitId: "s1", operation: "reuse", sourceStepId: "s1" },
      ],
    });
  });

  it("explicit PAPERCLIP_MISSION_CORE_BIN override works", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", rustBin);
    expect(await isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" })).toBe(true);
  });

  it("canned bin proves the Rust binary is invoked directly", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", cannedBin);
    expect(await normalizeMissionPlanDependencyGraphWithNodeFallback([{ id: "a" }])).toEqual({
      ok: false,
      diagnostics: [{ code: "rust-arm", message: "rust-arm" }],
    });
    expect(await isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" })).toBe(false);
    expect(await remapCanonicalDependenciesToStepIdsWithNodeFallback([{ id: "a", dependencies: [] }], ["s1"]))
      .toEqual([["rust-arm"]]);
    expect(await extractMissionQualityContractWithNodeFallback({ missionGoal: "x" })).toEqual(CANNED_QUALITY);
    expect(await renderMissionQualityContractSectionWithNodeFallback(CANNED_QUALITY)).toEqual(["rust-arm"]);
    expect(await parseMissionRevisionReusePlanRecordWithNodeFallback({})).toEqual(CANNED_REUSE);
    expect(await resolveMissionRevisionReuseClosureWithNodeFallback([], []))
      .toEqual({ ok: true, closure: ["rust-arm"] });
    expect(await buildCanonicalMissionRevisionDeltaWithNodeFallback({}, [])).toEqual({ rustArm: true });
  });

  it("legacy MISSION_CORE_RUST gate flags do not re-enable a TS fallback", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", cannedBin);
    for (const flag of ["", "0", "yes"]) {
      vi.stubEnv("MISSION_CORE_RUST", flag);
      expect(await isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" })).toBe(false);
    }
  });

  it("fails closed on non-JSON stdout instead of falling back to TS", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", garbageBin);
    await expect(isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" }))
      .rejects.toThrow(/bad_json \(is-unit-materialized\)/);
    await expect(normalizeMissionPlanDependencyGraphWithNodeFallback([{ id: "a" }]))
      .rejects.toThrow(/bad_json \(normalize-dependency-graph\)/);
  });

  it("fails closed on wrong response shape instead of falling back to TS", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", wrongShapeBin);
    await expect(isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" }))
      .rejects.toThrow(/bad_shape \(is-unit-materialized\)/);
    await expect(normalizeMissionPlanDependencyGraphWithNodeFallback([{ id: "a" }]))
      .rejects.toThrow(/bad_shape \(normalize-dependency-graph\)/);
  });

  it("fails closed on non-zero exit and passes stderr through", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", failingBin);
    await expect(isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" }))
      .rejects.toThrowError("boom semantic");
  });

  it("fails closed on missing binary path", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", path.join(dir, "does-not-exist"));
    await expect(isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" }))
      .rejects.toThrow(/spawn_error \(is-unit-materialized\)/);
  });

  it("fails closed on relative or blank non-empty env paths", async () => {
    for (const invalid of ["relative/paperclip-mission-core", "   "]) {
      vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", invalid);
      await expect(isMissionPlanUnitMaterializedWithNodeFallback({ id: "u" }))
        .rejects.toThrow(/Invalid PAPERCLIP_MISSION_CORE_BIN/);
    }
  });

  it("real bin semantic errors surface the Rust error message", async () => {
    vi.stubEnv("PAPERCLIP_MISSION_CORE_BIN", rustBin);
    await expect(remapCanonicalDependenciesToStepIdsWithNodeFallback([{ id: "a" }], []))
      .rejects.toThrowError("Canonical units and workflow steps must have equal length.");
    await expect(isMissionPlanUnitMaterializedWithNodeFallback(null as never))
      .rejects.toThrowError("Cannot read properties of null (reading 'sourceRef')");
  });
});
