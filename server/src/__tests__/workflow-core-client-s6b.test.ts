import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHistoricalQaSourceDefectCard } from "../services/workflow/qa-source-defect-card-historical.js";
import { buildHistoricalQaSourceDefectCardWithNodeFallback } from "../services/workflow/workflow-core-client-s6b.js";

/**
 * Stage 6B workflow-core Rust SSOT wiring tests.
 * TS fallback was removed; the Rust binary is authoritative and failures fail closed.
 * Full input parity remains in workflow-core-rust-parity-s6b.test.ts.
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

const CANNED_CARD = JSON.stringify({
  schemaVersion: 1, requestKey: "rust-arm-key", priority: "high", interactionType: "single_select",
  title: "RUST-ARM-TITLE", description: "rust arm", sourceType: "workflow_qa_rejection",
  sourceId: "r:p:0",
  sourceContext: { missionId: null, workflowId: null, workflowRunId: "r", artifactRefs: [] },
  definition: {
    options: [], actions: [], selection: { min: 1, max: 1 },
    comment: { mode: "optional", label: "m", maxLength: 1 },
    approvedScope: [], forbiddenScope: [], humanReview: { schemaVersion: "human-review-v1" },
  },
  issueId: null, continuationMode: "none",
});

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/workflow-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "wf-core-s6b-"));
  cannedBin = await writeBin("canned", `cat >/dev/null; echo '${CANNED_CARD}'`);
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

type CardInput = Parameters<typeof buildHistoricalQaSourceDefectCard>[0];

const base: CardInput = {
  workflowRunId: "run-1",
  producerStepId: "produce",
  iteration: 2,
  maxIterations: 3,
  findings: [
    { id: "f-1", layer: "source_data", summary: "원천 결함 요약" },
    { id: "f-2", layer: "artifact", summary: "산출물 결함 요약" },
  ],
  qaRefs: [
    { qaStepId: "qa-1", qaIssueId: "issue-1" },
    { qaStepId: "qa-2", qaIssueId: null },
  ],
  missionId: "m-1",
  linkIssueId: "issue-9",
  promotedFindingIds: ["f-2"],
};

const build = buildHistoricalQaSourceDefectCardWithNodeFallback;

describe("buildHistoricalQaSourceDefectCard Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_WORKFLOW_CORE_BIN is unset", async () => {
    const card = await build(base);
    expect(card).toEqual(buildHistoricalQaSourceDefectCard(base));
    expect(card.priority).toBe("high");
    expect(card.interactionType).toBe("single_select");
    expect(card.sourceType).toBe("workflow_qa_rejection");
  });

  it("ignores the legacy WORKFLOW_CORE_RUST gate and still invokes Rust", async () => {
    vi.stubEnv("WORKFLOW_CORE_RUST", "0");
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    const card = await build(base);
    expect(card.title).toBe("RUST-ARM-TITLE");
    expect(card.requestKey).toBe("rust-arm-key");
  });

  it("explicit PAPERCLIP_WORKFLOW_CORE_BIN override works", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    expect(await build(base)).toEqual(buildHistoricalQaSourceDefectCard(base));
  });

  it("matches the public card builder across empty/promoted/null-field variants", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    const variants: CardInput[] = [
      { ...base, findings: [], qaRefs: [], missionId: null, linkIssueId: null, promotedFindingIds: undefined },
      { ...base, iteration: 0, maxIterations: 1, promotedFindingIds: ["f-1", "ghost"] },
    ];
    for (const input of variants) {
      expect(await build(input)).toEqual(buildHistoricalQaSourceDefectCard(input));
    }
  });

  it("canned Rust response is returned verbatim", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    const card = await build(base);
    expect(card.title).toBe("RUST-ARM-TITLE");
    expect(card.requestKey).toBe("rust-arm-key");
  });

  it("fails closed on a missing binary path", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(dir, "does-not-exist"));
    await expect(build(base)).rejects.toThrow(/spawn_error/);
    await expect(build(base)).rejects.toThrow(/spawn_error/);
  });

  it("fails closed on a relative env path", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", "relative/paperclip-workflow-core");
    await expect(build(base)).rejects.toThrow(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
  });

  it("fails closed on wrong-shape stdout", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    await expect(build(base)).rejects.toThrow(/bad_shape/);
  });

  it("fails closed on non-JSON stdout", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", garbageBin);
    await expect(build(base)).rejects.toThrow(/bad_json/);
  });

  it("fails closed on non-zero exit", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", failingBin);
    await expect(build(base)).rejects.toThrow(/boom/);
  });

  it("semantic failure rejects through the strict Rust path", async () => {
    const bad = { ...base, findings: "ab" } as unknown as CardInput;
    await expect(build(bad)).rejects.toThrow();
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    await expect(build(bad)).rejects.toThrow();
  });
});
