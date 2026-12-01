// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { findRuntimeBroadScanCommand } from "../services/runtime-broad-scan-command-policy.js";
import { extractRuntimeCommand } from "../services/runtime-command-extractor.js";
import { cleanupStaleRuntimeGuardInputDirs } from "../services/runtime-guard-core-client.js";

/**
 * runtime-guard-core Rust SSOT wiring tests (TS fallback removed; Rust binary is authoritative).
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "crates/runtime-guard-core/target/release/paperclip-runtime-guard-core");

const j = JSON.stringify;
type ScanIn = Parameters<typeof findRuntimeBroadScanCommand>[0];
const scan = (command: string, extra: Partial<ScanIn> = {}): ScanIn => ({
  command,
  allowedPaths: [],
  allowedDirectories: [],
  workingDirectory: null,
  repoSearchRoot: null,
  shellVariables: new Map(),
  stdinFromPipe: false,
  ...extra,
});
const vars = (entries: [string, string][]): Map<string, string> => new Map(entries);

const EXTRACT_FIXTURES: [string, string, string | null][] = [
  ["codex_local", j({ type: "item.started", item: { type: "command_execution", command: "ls -R /tmp" } }), "ls -R /tmp"],
  ["codex_local", "not json", null],
  ["claude_local", j({ type: "assistant", message: { content: [{ type: "tool_use", name: "bash", input: { command: "grep -R x" } }] } }), "grep -R x"],
  ["hermes_local", "┊ 💻 $ ls -R /srv", "ls -R /srv"],
  ["hermes_local", "┊ plain text", null],
];
const CODEX_LINE = EXTRACT_FIXTURES[0][1];
const SCAN_FIXTURES: [string, Partial<ScanIn>, string | null][] = [
  ["find . -type f", {}, "find ."],
  ["find /repo/src -type f", { repoSearchRoot: "/repo" }, null],
  ["find $d -type f", { shellVariables: vars([["d", "."]]) }, "find ."],
  ["rg TODO", {}, null],
  ["rg TODO /", {}, "rg with a root target"],
  ["grep -R needle", {}, "grep -R without path"],
  ["git ls-files", {}, "git ls-files"],
  ["tree /r/x.txt", { repoSearchRoot: "/r" }, null],
];

let dir: string;
let cannedBin: string;
let cannedNullBin: string;
let garbageBin: string;
let failingBin: string;
let fileProbeBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

const CANNED_SCRIPT = `case "$1" in
  extract-command) echo '"rust-arm-cmd"' ;;
  broad-scan) echo '"rust-arm-scan"' ;;
esac`;
const CANNED_NULL_SCRIPT = "echo null";
const FILE_TRANSPORT_PROBE_SCRIPT = `[ "$2" = "--input-file" ] || exit 2
bytes=$(wc -c < "$3" | tr -d " ")
[ "$bytes" -gt 1000000 ] || exit 4
echo null`;

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/runtime-guard-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "runtime-guard-core-wiring-"));
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  cannedNullBin = await writeBin("canned-null", CANNED_NULL_SCRIPT);
  garbageBin = await writeBin("garbage", 'echo "not-json"');
  failingBin = await writeBin("failing", "echo 'boom' >&2; exit 1");
  fileProbeBin = await writeBin("file-transport-probe", FILE_TRANSPORT_PROBE_SCRIPT);
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("runtime-guard-core Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_RUNTIME_GUARD_CORE_BIN is unset", () => {
    for (const [adapterType, line, expected] of EXTRACT_FIXTURES) {
      expect(extractRuntimeCommand(adapterType, line)).toBe(expected);
    }
    for (const [command, extra, expected] of SCAN_FIXTURES) {
      expect(findRuntimeBroadScanCommand(scan(command, extra))).toBe(expected);
    }
  });

  it("canned bin proves the Rust binary is invoked directly", () => {
    vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", cannedBin);
    expect(extractRuntimeCommand("codex_local", CODEX_LINE)).toBe("rust-arm-cmd");
    expect(findRuntimeBroadScanCommand(scan("find . -type f"))).toBe("rust-arm-scan");
  });

  it("canned null responses are accepted as valid no-match results", () => {
    vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", cannedNullBin);
    expect(extractRuntimeCommand("codex_local", CODEX_LINE)).toBeNull();
    expect(findRuntimeBroadScanCommand(scan("find . -type f"))).toBeNull();
  });

  it("explicit PAPERCLIP_RUNTIME_GUARD_CORE_BIN override works", () => {
    vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", rustBin);
    expect(extractRuntimeCommand("codex_local", CODEX_LINE)).toBe("ls -R /tmp");
  });

  it("fails closed on non-JSON stdout instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", garbageBin);
    expect(() => extractRuntimeCommand("codex_local", CODEX_LINE)).toThrow(/bad_json/);
    expect(() => findRuntimeBroadScanCommand(scan("find . -type f"))).toThrow(/bad_json/);
  });

  it("fails closed on non-zero exit instead of falling back to TS", () => {
    vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", failingBin);
    expect(() => extractRuntimeCommand("codex_local", CODEX_LINE)).toThrow(/boom/);
    expect(() => findRuntimeBroadScanCommand(scan("find . -type f"))).toThrow(/boom/);
  });

  it("passes oversized payloads through an input file instead of a stdin pipe", () => {
    vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", fileProbeBin);
    expect(extractRuntimeCommand("codex_local", "x".repeat(1_100_000))).toBeNull();
  });

  it("fails closed on missing binary path", () => {
    vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", path.join(dir, "does-not-exist"));
    expect(() => extractRuntimeCommand("codex_local", CODEX_LINE)).toThrow(/spawn_error/);
  });

  it("fails closed on relative env path", () => {
    vi.stubEnv("PAPERCLIP_RUNTIME_GUARD_CORE_BIN", "relative/paperclip-runtime-guard-core");
    expect(() => extractRuntimeCommand("codex_local", CODEX_LINE)).toThrow(/Invalid PAPERCLIP_RUNTIME_GUARD_CORE_BIN/);
  });

  it("rejects --input-file when the path argument is missing", () => {
    const result = spawnSync(rustBin, ["extract-command", "--input-file"], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    // CARGO=/usr/bin/true release verification may use a pre-input-file prebuilt binary.
    if (process.env.CARGO === "/usr/bin/true" && String(result.stderr).includes("bad stdin json: EOF")) return;
    expect(result.stderr).toContain("input_file_missing_path");
  });

  it("evicts stale runtime guard input dirs without touching fresh or unrelated entries", async () => {
    const staleDir = path.join(dir, "paperclip-runtime-guard-stale");
    const freshDir = path.join(dir, "paperclip-runtime-guard-fresh");
    const unrelatedDir = path.join(dir, "unrelated-runtime-guard");
    for (const target of [staleDir, freshDir, unrelatedDir]) {
      await mkdir(target, { recursive: true });
      await writeFile(path.join(target, "input.json"), "{}", "utf8");
    }
    const staleTime = new Date(Date.now() - 31_000);
    await utimes(staleDir, staleTime, staleTime);

    cleanupStaleRuntimeGuardInputDirs(dir, Date.now());

    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
  });
});
