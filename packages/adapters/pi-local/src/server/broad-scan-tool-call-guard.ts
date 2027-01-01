// Pre-execution broad-scan guard for the Pi `tool_call` extension.
//
// Mirrors the server-side runtime broad-scan policy (server/src/services/runtime-broad-scan-tool-guard.ts
// and runtime-broad-scan-hook.ts) so a shell broad scan is cancelled BEFORE the shell
// process spawns. The Rust `runtime-guard-core` binary stays the single source of truth
// for the block judgment: this module only resolves that binary, transports the JSON
// payload (`--input-file` with 0o600, plus the legacy stdin fallback for old prebuilt
// binaries whose stderr matches "bad stdin json: EOF while parsing a value"), and converts
// a non-null verdict into `{ block: true, reason }` with the exact server recovery message.
//
// Strict fail-open contract: when PAPERWORK_BROAD_SCAN_SCOPE_JSON is absent or malformed,
// or the guard binary is missing/invalid/fails/times out (10s), the handler returns
// `undefined` so the tool call proceeds. The post-hoc runtime-broad-scan-hook.ts remains
// the authoritative audit layer.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseObject } from "@paperwork/adapter-utils/server-utils";
import type { PiToolCallHandler } from "./nested-cli-spawn-guard.js";

/** Env var carrying the serialized broad-scan scope from `execute.ts` into the Pi child. */
export const BROAD_SCAN_SCOPE_ENV = "PAPERWORK_BROAD_SCAN_SCOPE_JSON";

const SHELL_TOOLS = new Set(["bash", "powershell"]);
const BROAD_SEARCH_OVERRIDE = "experimental_allow";
const MISSION_SEARCH_SCOPES = new Set(["workProduct", "missionOutput", "repo", "logs", "config"]);
const GUARD_BIN_ENV_KEYS = ["PAPERWORK_RUNTIME_GUARD_CORE_BIN", "PAPERCLIP_RUNTIME_GUARD_CORE_BIN"] as const;
const GUARD_BINARY_NAMES = ["paperwork-runtime-guard-core", "paperclip-runtime-guard-core"];
// 5 levels up from packages/adapters/pi-local/{src|dist}/server/ -> repository root.
const GUARD_BIN_FALLBACK_ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const GUARD_BIN_BASE_DIRS = [
  path.join(GUARD_BIN_FALLBACK_ROOT, "crates", "runtime-guard-core", "target", "release"),
  path.join(GUARD_BIN_FALLBACK_ROOT, "target", "release"),
  path.join(GUARD_BIN_FALLBACK_ROOT, "target", "debug"),
];
const GUARD_CORE_TIMEOUT_MS = 10_000;
const GUARD_CORE_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const GUARD_CORE_TMP_PREFIX = "paperwork-broad-scan-guard-";
// Old prebuilt release binaries predate --input-file; their exact failure signature
// ("bad stdin json: EOF while parsing a value") is the only accepted stdin fallback.
const LEGACY_STDIN_EOF_ERROR = "bad stdin json: EOF while parsing a value";

function buildBroadScanBlockReason(matched: string): string {
  return `Step Input Manifest blocked runtime broad scan command: "${matched}". Recover BEFORE retrying a broad command: call missionSearch (POST /api/agents/me/mission-search) or read a declared workProduct/dependency path first; only then retry a scan with a specific declared file path or an allowed repo broad-scan scope.`;
}

/** Ported verbatim from server/src/services/runtime-broad-scan-context.ts:74-76. */
export function containsWorkingDirectoryChange(command: string): boolean {
  return /(^|[\s;(])(cd|pushd|popd)\s/i.test(command);
}

export interface BroadScanScope {
  readonly allowedPaths: readonly string[];
  readonly allowedDirectories: readonly string[];
  readonly workingDirectory: string | null;
  readonly repoSearchRoot: string | null;
}

type GuardCoreOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

interface ShellSegment {
  readonly command: string;
  readonly stdinFromPipe: boolean;
}

function nonEmptyStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
}

function normalizeMissionSearchScopes(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const scopes = raw
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => MISSION_SEARCH_SCOPES.has(entry));
  return Array.from(new Set(scopes));
}

/** readAllowedFileViewPaths ported from server/src/services/runtime-broad-scan-context.ts. */
function readAllowedFileViewPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => parseObject(entry).relativePath)
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

/**
 * Pure builder used by `execute.ts`. Reads the exact context fields the server
 * guard/hook read (paperclipStepInputManifest.guardrails, paperclipRuntimeSearchPaths,
 * paperclipFileViews, paperclipWorkspace) and applies the exact server bypass rule
 * (runtime-broad-scan-context.ts:68-71): `experimental_allow` override, or
 * `broadScanAllowed === true && !declared`.
 *
 * Returns the serialized scope JSON for childEnv[BROAD_SCAN_SCOPE_ENV], or `null`
 * when the run is bypassed (the env var must then be omitted). Only declared path
 * strings are serialized — no secrets.
 */
export function buildBroadScanScopeEnvValue(context: Record<string, unknown>): string | null {
  const manifest = parseObject(context.paperclipStepInputManifest);
  const guardrails = parseObject(manifest.guardrails);
  const permissions = parseObject(context.paperclipRuntimeSearchPaths);
  const declared = permissions.version === 1;
  const workingDirectoryRaw = permissions.workingDirectory;
  const workingDirectory = typeof workingDirectoryRaw === "string" && workingDirectoryRaw.trim().length > 0
    ? workingDirectoryRaw
    : null;
  const outputDirectoryRaw = permissions.outputDirectory;
  const outputDirectory = typeof outputDirectoryRaw === "string" && outputDirectoryRaw.trim().length > 0
    ? outputDirectoryRaw
    : null;
  const allowedSearchScopes = normalizeMissionSearchScopes(permissions.allowedSearchScopes);
  const broadScanRepoAllowed = typeof permissions.broadScanRepoAllowed === "boolean"
    ? permissions.broadScanRepoAllowed
    : allowedSearchScopes.includes("repo");
  // readBroadSearchOverride port: version-1 snapshot, marker present, repo scan allowed.
  const broadSearchOverride = declared
    && permissions.broadSearchOverride === BROAD_SEARCH_OVERRIDE
    && broadScanRepoAllowed
    ? BROAD_SEARCH_OVERRIDE
    : null;
  if (broadSearchOverride === BROAD_SEARCH_OVERRIDE) return null;
  if (guardrails.broadScanAllowed === true && !declared) return null;

  const allowedPaths = [...readAllowedFileViewPaths(context.paperclipFileViews), ...nonEmptyStringArray(permissions.dependencyFiles)];
  const allowedDirectories = [
    ...(outputDirectory ? [outputDirectory] : []),
    ...nonEmptyStringArray(permissions.dependencyDirectories),
  ];
  const workspace = parseObject(context.paperclipWorkspace);
  const workspaceCwd = workspace.cwd;
  const declaredWorkingDirectory = workingDirectory
    ?? (typeof workspaceCwd === "string" && workspaceCwd.trim().length > 0 ? workspaceCwd : null);
  return JSON.stringify({
    allowedPaths,
    allowedDirectories,
    workingDirectory: declaredWorkingDirectory,
    repoSearchRoot: broadScanRepoAllowed ? declaredWorkingDirectory : null,
  });
}

/** Parses env[BROAD_SCAN_SCOPE_ENV]; absent/malformed/invalid shape returns null (fail-open). */
export function parseBroadScanScopeEnv(raw: string | undefined): BroadScanScope | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.allowedPaths) || !Array.isArray(record.allowedDirectories)) return null;
  if (!record.allowedPaths.every((entry) => typeof entry === "string")) return null;
  if (!record.allowedDirectories.every((entry) => typeof entry === "string")) return null;
  const { workingDirectory, repoSearchRoot } = record;
  if (workingDirectory !== null && typeof workingDirectory !== "string") return null;
  if (repoSearchRoot !== null && typeof repoSearchRoot !== "string") return null;
  return {
    allowedPaths: record.allowedPaths,
    allowedDirectories: record.allowedDirectories,
    workingDirectory,
    repoSearchRoot,
  };
}

/**
 * Rust binary resolver (invocation plumbing accepted per brief):
 *   1. PAPERWORK_RUNTIME_GUARD_CORE_BIN / PAPERCLIP_RUNTIME_GUARD_CORE_BIN (absolute path only).
 *   2. Repo-root fallback: crates/runtime-guard-core/target/release, target/release,
 *      target/debug x [paperwork-runtime-guard-core, paperclip-runtime-guard-core].
 * Returns null (fail-open) when nothing resolves or an env override is invalid.
 */
function resolveGuardCoreBinary(env: Record<string, string | undefined>): string | null {
  for (const key of GUARD_BIN_ENV_KEYS) {
    const configured = env[key];
    if (configured !== undefined && configured.trim() !== "") {
      return path.isAbsolute(configured) && !configured.includes("\0") ? configured : null;
    }
  }
  for (const baseDir of GUARD_BIN_BASE_DIRS) {
    for (const name of GUARD_BINARY_NAMES) {
      const candidate = path.join(baseDir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function stringOutcome(response: unknown): GuardCoreOutcome<string> | null {
  return typeof response === "string" ? { ok: true, value: response } : null;
}

function nullableStringOutcome(response: unknown): GuardCoreOutcome<string | null> | null {
  return typeof response === "string" || response === null ? { ok: true, value: response } : null;
}

function variablesOutcome(response: unknown): GuardCoreOutcome<ReadonlyMap<string, string>> | null {
  if (typeof response !== "object" || response === null || Array.isArray(response)) return null;
  const entries = Object.entries(response as Record<string, unknown>);
  if (!entries.every(([, value]) => typeof value === "string")) return null;
  return { ok: true, value: new Map(entries as [string, string][]) };
}

function segmentsOutcome(response: unknown): GuardCoreOutcome<readonly ShellSegment[]> | null {
  if (!Array.isArray(response)) return null;
  const segments: ShellSegment[] = [];
  for (const item of response) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (typeof record.command !== "string" || typeof record.stdinFromPipe !== "boolean") return null;
    segments.push({ command: record.command, stdinFromPipe: record.stdinFromPipe });
  }
  return { ok: true, value: segments };
}

/**
 * Runs one runtime-guard-core subcommand with the server's exact transport:
 * mkdtemp + input.json (0o600) + `--input-file`, falling back to legacy stdin only
 * when stderr matches the old-binary EOF signature. Any spawn/exit/JSON/shape
 * error returns { ok: false } so callers fail open.
 */
function runGuardCore<T>(
  bin: string,
  subcommand: string,
  payload: unknown,
  validate: (response: unknown) => GuardCoreOutcome<T> | null,
): GuardCoreOutcome<T> {
  let inputDir: string;
  try {
    inputDir = mkdtempSync(path.join(tmpdir(), GUARD_CORE_TMP_PREFIX));
  } catch {
    return { ok: false };
  }
  try {
    const inputPath = path.join(inputDir, "input.json");
    try {
      writeFileSync(inputPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    } catch {
      return { ok: false };
    }
    const spawnOptions = {
      encoding: "utf8" as const,
      maxBuffer: GUARD_CORE_MAX_BUFFER_BYTES,
      timeout: GUARD_CORE_TIMEOUT_MS,
    };
    let result = spawnSync(bin, [subcommand, "--input-file", inputPath], spawnOptions);
    if (result.status !== 0 && String(result.stderr ?? "").includes(LEGACY_STDIN_EOF_ERROR)) {
      result = spawnSync(bin, [subcommand], { ...spawnOptions, input: JSON.stringify(payload) });
    }
    if (result.error !== undefined || result.status !== 0) return { ok: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(result.stdout));
    } catch {
      return { ok: false };
    }
    return validate(parsed) ?? { ok: false };
  } finally {
    try {
      rmSync(inputDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Creates the pi `tool_call` handler that blocks broad-scan shell commands before
 * spawn. Only bash/powershell tools are inspected; every failure mode (missing or
 * malformed scope env, missing/invalid/failing binary) fails open with `undefined`.
 */
export function createBroadScanToolCallGuardHandler(env: Record<string, string | undefined> = process.env): PiToolCallHandler {
  return (event) => {
    const toolName = typeof event?.toolName === "string" ? event.toolName.trim().toLowerCase() : "";
    if (!SHELL_TOOLS.has(toolName)) return undefined;
    const command = event?.input && typeof event.input === "object"
      ? (event.input as { command?: unknown }).command
      : undefined;
    if (typeof command !== "string" || command.length === 0) return undefined;
    const scope = parseBroadScanScopeEnv(env[BROAD_SCAN_SCOPE_ENV]);
    if (scope === null) return undefined;
    const bin = resolveGuardCoreBinary(env);
    if (bin === null) return undefined;

    const normalized = runGuardCore(bin, "normalize", { command }, stringOutcome);
    if (!normalized.ok) return undefined;
    const shellVariables = runGuardCore(bin, "variables", { command: normalized.value }, variablesOutcome);
    if (!shellVariables.ok) return undefined;
    const segments = runGuardCore(bin, "segments", { command: normalized.value }, segmentsOutcome);
    if (!segments.ok) return undefined;

    // Server context pre-filter: a cd/pushd/popd makes the declared cwd and repo
    // search root unresolvable, so `cd /repo && grep -r foo .` cannot sneak past.
    const workingDirectoryChanged = containsWorkingDirectoryChange(normalized.value);
    const workingDirectory = workingDirectoryChanged ? null : scope.workingDirectory;
    const repoSearchRoot = workingDirectoryChanged ? null : scope.repoSearchRoot;

    for (const segment of segments.value) {
      const matched = runGuardCore(
        bin,
        "broad-scan",
        {
          command: segment.command,
          allowedPaths: [...scope.allowedPaths],
          allowedDirectories: [...scope.allowedDirectories],
          workingDirectory,
          repoSearchRoot,
          shellVariables: Object.fromEntries(shellVariables.value),
          stdinFromPipe: segment.stdinFromPipe,
        },
        nullableStringOutcome,
      );
      if (!matched.ok) return undefined;
      if (matched.value !== null) {
        return { block: true, reason: buildBroadScanBlockReason(matched.value) };
      }
    }
    return undefined;
  };
}
