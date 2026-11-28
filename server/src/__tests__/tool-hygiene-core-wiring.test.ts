// [목적] tool-hygiene-core Rust SSOT wiring 검증.
//   TS fallback 은 제거됐다. env 미설정이면 workspace Rust 바이너리를 자동 해석하고,
//   깨진/없는/상대 경로와 spawn/exit/JSON/shape 계약 오류는 전부 fail-closed throw 다.
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeAgentToolFingerprint,
  hasToolSurfaceChanged,
  type AgentToolFingerprintInput,
} from "../services/tool-fingerprint.js";
import {
  condenseDuplicateToolErrorBody,
  normalizeToolErrorSignature,
  resetToolErrorHygieneForTests,
} from "../services/tool-result-hygiene.js";
import { isSensitiveToolEnvKey } from "../services/tool-env-sensitivity.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "crates/tool-hygiene-core/target/release/paperclip-tool-hygiene-core");

let dir: string;
let cannedBin: string;
let garbageBin: string;
let failingBin: string;
let badShapeBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

/** canned 응답은 전부 Rust 실행 marker — 실제 바이너리 호출이 서비스 표면까지 연결됨을 증명한다. */
const CANNED_SCRIPT = `cat >/dev/null
case "$1" in
  compute-agent-tool-fingerprint) echo '"rust-arm-fp"' ;;
  has-tool-surface-changed) echo '{"changed":true,"currentFingerprint":"rust-arm-fp"}' ;;
  normalize-tool-error-signature) echo '"rust-arm-norm"' ;;
  tool-error-signature-key) echo '"rust-arm-key"' ;;
  condense-tool-error-text) echo '"rust-arm-condensed"' ;;
  is-sensitive-tool-env-key) echo 'true' ;;
esac`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/tool-hygiene-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "tool-hygiene-core-wiring-"));
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom' >&2; exit 1");
  badShapeBin = await writeBin("bad-shape", 'cat >/dev/null; echo "{}"');
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", ""); // resolver 는 빈값을 unset 과 같게 auto-resolution 으로 취급
  resetToolErrorHygieneForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type FpInput = Parameters<typeof computeAgentToolFingerprint>[0];
const FP_INPUT: FpInput = {
  adapterType: "pi",
  model: "gpt-5",
  instructionsText: "follow rules",
  mcpServers: [{ name: "b" }, { name: "a", args: ["-y", "mcp"], disabledTools: ["x", "x", " y "] }],
  allowedTools: ["write", "read", "write", " exec "],
  envKeys: { B: "two", A: "one" },
};
const NORM_TEXT = "  Error 404 \t Not  Found12  ";
const CONDENSE_INPUT = { runId: "wiring", tool: "search", status: 500, body: { error: "HTTP 400 bad request" } };

/** private signatureKey·condense 시임을 공개 면으로 두루고 Map 상태를 격리한다. */
function condenseTwice(): Array<{ error: unknown; duplicateCount: number }> {
  resetToolErrorHygieneForTests();
  const out: Array<{ error: unknown; duplicateCount: number }> = [];
  for (let i = 0; i < 2; i += 1) {
    const r = condenseDuplicateToolErrorBody(CONDENSE_INPUT);
    out.push({ error: r.body.error, duplicateCount: r.duplicateCount });
  }
  return out;
}

describe("tool-hygiene-core Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_TOOL_HYGIENE_CORE_BIN is unset", () => {
    const fp = computeAgentToolFingerprint(FP_INPUT);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(hasToolSurfaceChanged("deadbeef", FP_INPUT)).toEqual({ changed: true, currentFingerprint: fp });
    expect(hasToolSurfaceChanged(fp, FP_INPUT)).toEqual({ changed: false, currentFingerprint: fp });
    expect(normalizeToolErrorSignature(NORM_TEXT)).toBe("error # not found#");
    expect(isSensitiveToolEnvKey("API_KEY")).toBe(true);
    expect(isSensitiveToolEnvKey("HOME")).toBe(false);
    const condensed = condenseTwice();
    expect(condensed[0]).toEqual({ error: CONDENSE_INPUT.body.error, duplicateCount: 1 });
    expect(String(condensed[1].error)).toContain("[duplicate tool error ×2");
    expect(condensed[1].duplicateCount).toBe(2);
  });

  it("canned bin proves the Rust binary is invoked directly", () => {
    vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", cannedBin);
    expect(computeAgentToolFingerprint(FP_INPUT)).toBe("rust-arm-fp");
    expect(hasToolSurfaceChanged("x", FP_INPUT)).toEqual({ changed: true, currentFingerprint: "rust-arm-fp" });
    expect(normalizeToolErrorSignature(NORM_TEXT)).toBe("rust-arm-norm");
    expect(isSensitiveToolEnvKey("HOME")).toBe(true);
    expect(condenseTwice()).toEqual([
      { error: CONDENSE_INPUT.body.error, duplicateCount: 1 },
      { error: "rust-arm-condensed", duplicateCount: 2 },
    ]);
  });

  it("explicit PAPERCLIP_TOOL_HYGIENE_CORE_BIN override works", () => {
    vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", rustBin);
    expect(computeAgentToolFingerprint(FP_INPUT)).toMatch(/^[0-9a-f]{64}$/);
    expect(normalizeToolErrorSignature(NORM_TEXT)).toBe("error # not found#");
  });

  it("fails closed on non-JSON stdout instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", garbageBin);
    expect(() => computeAgentToolFingerprint(FP_INPUT)).toThrow(/bad_json/);
    expect(() => normalizeToolErrorSignature(NORM_TEXT)).toThrow(/bad_json/);
    expect(() => isSensitiveToolEnvKey("HOME")).toThrow(/bad_json/);
  });

  it("fails closed on non-zero exit instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", failingBin);
    expect(() => computeAgentToolFingerprint(FP_INPUT)).toThrow(/boom/);
    expect(() => hasToolSurfaceChanged("deadbeef", FP_INPUT)).toThrow(/boom/);
    expect(() => normalizeToolErrorSignature(NORM_TEXT)).toThrow(/boom/);
    expect(() => condenseTwice()).toThrow(/boom/);
  });

  it("fails closed on bad response shape instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", badShapeBin);
    expect(() => computeAgentToolFingerprint(FP_INPUT)).toThrow(/bad_shape/);
    expect(() => hasToolSurfaceChanged("deadbeef", FP_INPUT)).toThrow(/bad_shape/);
    expect(() => normalizeToolErrorSignature(NORM_TEXT)).toThrow(/bad_shape/);
    expect(() => isSensitiveToolEnvKey("HOME")).toThrow(/bad_shape/);
  });

  it("fails closed on missing binary path", () => {
    vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", path.join(dir, "does-not-exist"));
    expect(() => computeAgentToolFingerprint(FP_INPUT)).toThrow(/spawn_error/);
    expect(() => normalizeToolErrorSignature(NORM_TEXT)).toThrow(/spawn_error/);
  });

  it("fails closed on relative env path", () => {
    vi.stubEnv("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", "relative/paperclip-tool-hygiene-core");
    expect(() => computeAgentToolFingerprint(FP_INPUT)).toThrow(/Invalid PAPERCLIP_TOOL_HYGIENE_CORE_BIN/);
    expect(() => normalizeToolErrorSignature(NORM_TEXT)).toThrow(/Invalid PAPERCLIP_TOOL_HYGIENE_CORE_BIN/);
  });

  it("fails closed on non-JSON-serializable input instead of substituting TS behavior", () => {
    const circular: Record<string, unknown> = { ...FP_INPUT };
    circular.self = circular;
    expect(() => computeAgentToolFingerprint(circular as unknown as AgentToolFingerprintInput)).toThrow();
  });
});
