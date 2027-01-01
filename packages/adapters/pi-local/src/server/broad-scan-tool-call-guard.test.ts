import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BROAD_SCAN_SCOPE_ENV,
  buildBroadScanScopeEnvValue,
  containsWorkingDirectoryChange,
  createBroadScanToolCallGuardHandler,
} from "./broad-scan-tool-call-guard.js";

/**
 * Pre-execution broad-scan guard tests.
 *
 * Real-policy cases spawn the actual `runtime-guard-core` Rust binary (the SSOT for the
 * block judgment). They fail loudly when the binary is missing in CI and are skipped
 * locally only when no binary can be resolved — build it in this worktree with
 * `cargo build --release --manifest-path crates/runtime-guard-core/Cargo.toml`.
 * Pure fail-open and bypass-rule cases always run.
 */

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const guardBinaryNames = ["paperwork-runtime-guard-core", "paperclip-runtime-guard-core"];
const guardBaseDirs = [
  path.join(repoRoot, "crates", "runtime-guard-core", "target", "release"),
  path.join(repoRoot, "target", "release"),
  path.join(repoRoot, "target", "debug"),
];

function resolveRealGuardBinary(): string | null {
  const fromEnv = process.env.PAPERWORK_RUNTIME_GUARD_CORE_BIN ?? process.env.PAPERCLIP_RUNTIME_GUARD_CORE_BIN;
  if (fromEnv !== undefined && fromEnv.trim() !== "" && path.isAbsolute(fromEnv)) return fromEnv;
  for (const baseDir of guardBaseDirs) {
    for (const name of guardBinaryNames) {
      const candidate = path.join(baseDir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const realGuardBin = resolveRealGuardBinary();
const inCi = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
if (inCi && realGuardBin === null) {
  throw new Error(
    "runtime-guard-core Rust binary missing in CI; build crates/runtime-guard-core (cargo build --release) before running broad-scan real-policy tests",
  );
}

const SERVER_BLOCK_REASON = (matched: string): string =>
  `Step Input Manifest blocked runtime broad scan command: "${matched}". Recover BEFORE retrying a broad command: call missionSearch (POST /api/agents/me/mission-search) or read a declared workProduct/dependency path first; only then retry a scan with a specific declared file path or an allowed repo broad-scan scope.`;

const DECLARED_SCOPE_JSON = JSON.stringify({
  allowedPaths: ["/repo/steps/collect/evidence.json"],
  allowedDirectories: ["/repo/steps/collect"],
  workingDirectory: "/repo/steps/collect",
  repoSearchRoot: null,
});

const REPO_ALLOWED_SCOPE_JSON = JSON.stringify({
  allowedPaths: ["/repo/steps/collect/evidence.json"],
  allowedDirectories: ["/repo/steps/collect"],
  workingDirectory: "/repo/steps/collect",
  repoSearchRoot: "/repo",
});

const shellEvent = (command: string): { toolName: string; input: { command: string } } => ({
  toolName: "bash",
  input: { command },
});

let cannedDir: string;

async function writeCannedBin(name: string, body: string): Promise<string> {
  const binPath = path.join(cannedDir, name);
  writeFileSync(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

beforeAll(() => {
  cannedDir = mkdtempSync(path.join(tmpdir(), "broad-scan-guard-test-"));
});

afterAll(() => {
  rmSync(cannedDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------
// Real-policy cases (Rust SSOT binary). Skipped locally only when the binary is absent.
// ---------------------------------------------------------------------------------------
const realPolicySuite = realGuardBin === null ? describe.skip : describe;

realPolicySuite("broad-scan tool_call guard with real runtime-guard-core policy", () => {
  it("blocks grep -rln on an undeclared repo root before the shell spawns", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin!,
    });
    const result = await handler(shellEvent('grep -rln "foo" /repo'));
    expect(result).toEqual({ block: true, reason: SERVER_BLOCK_REASON("grep -R without path") });
  });

  it("resolves the binary through the legacy PAPERCLIP_RUNTIME_GUARD_CORE_BIN env key", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERCLIP_RUNTIME_GUARD_CORE_BIN: realGuardBin!,
    });
    const result = await handler(shellEvent('grep -rln "foo" /repo'));
    expect(result?.block).toBe(true);
  });

  it("resolves the binary through the repo-root fallback dirs (dual-name search order)", async () => {
    const handler = createBroadScanToolCallGuardHandler({ [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON });
    const result = await handler(shellEvent('grep -rln "foo" /repo'));
    expect(result?.block).toBe(true);
  });

  it("blocks `cd <root> && grep -r foo .` (containsWorkingDirectoryChange parity)", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin!,
    });
    const result = await handler(shellEvent("cd /repo && grep -r foo ."));
    expect(result).toEqual({ block: true, reason: SERVER_BLOCK_REASON("grep -R without path") });
  });

  it("keeps the cd pre-filter conservative even when repoSearchRoot is declared", async () => {
    // Without the cd pre-filter, `sub` would resolve inside the declared repoSearchRoot
    // and pass; with it (server parity), the changed cwd makes the target unresolvable.
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: REPO_ALLOWED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin!,
    });
    const blocked = await handler(shellEvent("cd /repo && grep -r foo sub"));
    expect(blocked?.block).toBe(true);
    const allowed = await handler(shellEvent("grep -r foo sub"));
    expect(allowed).toBeUndefined();
  });

  it("allows a scoped grep on an exact allowedPath", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin!,
    });
    const result = await handler(shellEvent('grep -rln "foo" /repo/steps/collect/evidence.json'));
    expect(result).toBeUndefined();
  });

  it("allows a scoped grep on a file inside an allowedDirectory", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin!,
    });
    const result = await handler(shellEvent("grep -rn needle /repo/steps/collect/raw.json"));
    expect(result).toBeUndefined();
  });

  it("ignores non-shell tools and commands without a command string", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin!,
    });
    expect(await handler({ toolName: "read", input: { command: "grep -R foo ." } })).toBeUndefined();
    expect(await handler({ toolName: "bash", input: {} })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------
// Pure fail-open cases (always run — no Rust binary required).
// ---------------------------------------------------------------------------------------
describe("broad-scan tool_call guard fail-open contract", () => {
  it("returns undefined when PAPERWORK_BROAD_SCAN_SCOPE_JSON is missing (bypassed runs omit it)", async () => {
    const handler = createBroadScanToolCallGuardHandler({ PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin ?? "/bin/true" });
    expect(await handler(shellEvent('grep -rln "foo" /repo'))).toBeUndefined();
  });

  it("returns undefined when the scope env holds malformed JSON", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: "{not json",
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin ?? "/bin/true",
    });
    expect(await handler(shellEvent('grep -rln "foo" /repo'))).toBeUndefined();
  });

  it("returns undefined when the scope env holds an invalid shape", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: JSON.stringify({ allowedPaths: "not-a-list" }),
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: realGuardBin ?? "/bin/true",
    });
    expect(await handler(shellEvent('grep -rln "foo" /repo'))).toBeUndefined();
  });

  it("returns undefined when the guard binary is missing", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: path.join(cannedDir, "does-not-exist"),
    });
    expect(await handler(shellEvent('grep -rln "foo" /repo'))).toBeUndefined();
  });

  it("returns undefined when the guard binary env override is a relative path (absolute only)", async () => {
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: "relative/path/to/guard-core",
    });
    expect(await handler(shellEvent('grep -rln "foo" /repo'))).toBeUndefined();
  });

  it("returns undefined when the guard binary exits non-zero", async () => {
    const failingBin = await writeCannedBin("failing.sh", "exit 1");
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: failingBin,
    });
    expect(await handler(shellEvent('grep -rln "foo" /repo'))).toBeUndefined();
  });

  it("returns undefined when the guard binary prints invalid JSON", async () => {
    const garbageBin = await writeCannedBin("garbage.sh", "echo 'not-json'");
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: garbageBin,
    });
    expect(await handler(shellEvent('grep -rln "foo" /repo'))).toBeUndefined();
  });

  it("falls back to the legacy stdin transport for old binaries with the exact EOF signature", async () => {
    const legacyBin = await writeCannedBin(
      "legacy-stdin.sh",
      `if [ "$2" = "--input-file" ]; then
  echo "bad stdin json: EOF while parsing a value" >&2
  exit 1
fi
case "$1" in
  normalize) echo '"cd /repo && grep -r foo ."' ;;
  variables) echo '{}' ;;
  segments) echo '[{"command":"cd /repo","stdinFromPipe":false},{"command":"grep -r foo .","stdinFromPipe":false}]' ;;
  broad-scan) echo 'null' ;;
  *) exit 3 ;;
esac`,
    );
    const handler = createBroadScanToolCallGuardHandler({
      [BROAD_SCAN_SCOPE_ENV]: DECLARED_SCOPE_JSON,
      PAPERWORK_RUNTIME_GUARD_CORE_BIN: legacyBin,
    });
    // The legacy transport answers every subcommand and reports no broad scan.
    expect(await handler(shellEvent("cd /repo && grep -r foo ."))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------
// containsWorkingDirectoryChange parity with the server regex.
// ---------------------------------------------------------------------------------------
describe("containsWorkingDirectoryChange", () => {
  it.each([
    ["cd /repo && grep -r foo .", true],
    ["pushd /repo", true],
    ["popd >/dev/null", true],
    ["grep -r foo .", false],
    ["popd", false],
    ["echo 'cd somewhere'", false],
  ])("%s -> %s", (command, expected) => {
    expect(containsWorkingDirectoryChange(command)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------------------
// Bypass rule / scope serialization (exported pure builder used by execute.ts).
// ---------------------------------------------------------------------------------------
describe("buildBroadScanScopeEnvValue bypass rule and serialization", () => {
  const declaredPaths = {
    version: 1,
    workingDirectory: "/repo/steps/collect",
    outputDirectory: "/repo/steps/outline",
    dependencyFiles: ["/repo/steps/collect/evidence.json"],
    dependencyDirectories: ["/repo/steps/collect"],
    allowedSearchScopes: ["workProduct", "missionOutput"],
    broadScanRepoAllowed: false,
  };
  const baseContext = {
    paperclipStepInputManifest: { version: 1, guardrails: { broadScanAllowed: false } },
    paperclipRuntimeSearchPaths: declaredPaths,
    paperclipFileViews: [{ relativePath: "/repo/views/note.md" }],
    paperclipWorkspace: { cwd: "/repo" },
  };

  it("omits PAPERWORK_BROAD_SCAN_SCOPE_JSON when broadSearchOverride is experimental_allow", () => {
    const value = buildBroadScanScopeEnvValue({
      ...baseContext,
      paperclipRuntimeSearchPaths: {
        ...declaredPaths,
        allowedSearchScopes: ["workProduct", "missionOutput", "repo"],
        broadScanRepoAllowed: true,
        broadSearchOverride: "experimental_allow",
      },
    });
    expect(value).toBeNull();
  });

  it("ignores the override marker when the snapshot is not version 1", () => {
    const value = buildBroadScanScopeEnvValue({
      ...baseContext,
      paperclipRuntimeSearchPaths: {
        ...declaredPaths,
        version: 2,
        broadSearchOverride: "experimental_allow",
      },
    });
    // Version-2 snapshots cannot carry a valid override; nothing else bypasses here.
    expect(value).not.toBeNull();
  });

  it("ignores the override marker when broadScanRepoAllowed is false", () => {
    const value = buildBroadScanScopeEnvValue({
      ...baseContext,
      paperclipRuntimeSearchPaths: {
        ...declaredPaths,
        broadSearchOverride: "experimental_allow",
      },
    });
    // readBroadSearchOverride gating: version-1 marker is only honored when repo scans are allowed.
    expect(value).not.toBeNull();
  });

  it("omits the scope when broadScanAllowed is true and nothing is declared", () => {
    const value = buildBroadScanScopeEnvValue({
      paperclipStepInputManifest: { version: 1, guardrails: { broadScanAllowed: true } },
      paperclipRuntimeSearchPaths: { notDeclared: true },
    });
    expect(value).toBeNull();
  });

  it("keeps the scope when broadScanAllowed is true but paths are declared", () => {
    const value = buildBroadScanScopeEnvValue({
      ...baseContext,
      paperclipStepInputManifest: { version: 1, guardrails: { broadScanAllowed: true } },
    });
    expect(value).not.toBeNull();
  });

  it("serializes the exact server scope fields from the declared context", () => {
    const value = buildBroadScanScopeEnvValue(baseContext);
    expect(value).not.toBeNull();
    expect(JSON.parse(value!)).toEqual({
      allowedPaths: ["/repo/views/note.md", "/repo/steps/collect/evidence.json"],
      allowedDirectories: ["/repo/steps/outline", "/repo/steps/collect"],
      workingDirectory: "/repo/steps/collect",
      repoSearchRoot: null,
    });
  });

  it("serializes repoSearchRoot from the declared working directory when repo scans are allowed", () => {
    const value = buildBroadScanScopeEnvValue({
      ...baseContext,
      paperclipRuntimeSearchPaths: { ...declaredPaths, broadScanRepoAllowed: true },
    });
    expect(JSON.parse(value!).repoSearchRoot).toBe("/repo/steps/collect");
  });

  it("falls back to the workspace cwd when the declared working directory is absent", () => {
    const value = buildBroadScanScopeEnvValue({
      ...baseContext,
      paperclipRuntimeSearchPaths: { ...declaredPaths, workingDirectory: null },
    });
    expect(JSON.parse(value!).workingDirectory).toBe("/repo");
  });

  it("emits a scope even when the context declares nothing (guard stays active, empty scope)", () => {
    const value = buildBroadScanScopeEnvValue({
      paperclipStepInputManifest: { version: 1, guardrails: { broadScanAllowed: false } },
    });
    expect(JSON.parse(value!)).toEqual({
      allowedPaths: [],
      allowedDirectories: [],
      workingDirectory: null,
      repoSearchRoot: null,
    });
  });
});
