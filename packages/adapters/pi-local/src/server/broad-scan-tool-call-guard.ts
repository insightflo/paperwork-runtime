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
import {
  containsWorkingDirectoryChange,
  nullableStringFromGuardCoreResponse,
  resolveRuntimeGuardCoreBinary,
  runRuntimeGuardCore,
  segmentsFromGuardCoreResponse,
  stringFromGuardCoreResponse,
  variablesFromGuardCoreResponse,
} from "@paperwork/adapter-utils/runtime-guard-core";
import { parseObject } from "@paperwork/adapter-utils/server-utils";
import type { PiToolCallHandler } from "./nested-cli-spawn-guard.js";

export { containsWorkingDirectoryChange };

/** Env var carrying the serialized broad-scan scope from `execute.ts` into the Pi child. */
export const BROAD_SCAN_SCOPE_ENV = "PAPERWORK_BROAD_SCAN_SCOPE_JSON";

const SHELL_TOOLS = new Set(["bash", "powershell"]);
const BROAD_SEARCH_OVERRIDE = "experimental_allow";
const MISSION_SEARCH_SCOPES = new Set(["workProduct", "missionOutput", "repo", "logs", "config"]);
const GUARD_CORE_TMP_PREFIX = "paperwork-broad-scan-guard-";

function buildBroadScanBlockReason(matched: string): string {
  return `Step Input Manifest blocked runtime broad scan command: "${matched}". Recover BEFORE retrying a broad command: call missionSearch (POST /api/agents/me/mission-search) or read a declared workProduct/dependency path first; only then retry a scan with a specific declared file path or an allowed repo broad-scan scope.`;
}

export interface BroadScanScope {
  readonly allowedPaths: readonly string[];
  readonly allowedDirectories: readonly string[];
  readonly workingDirectory: string | null;
  readonly repoSearchRoot: string | null;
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
    const bin = resolveRuntimeGuardCoreBinary(env);
    if (bin === null) return undefined;

    const runOptions = { tmpPrefix: GUARD_CORE_TMP_PREFIX };
    const normalized = runRuntimeGuardCore(bin, "normalize", { command }, stringFromGuardCoreResponse, runOptions);
    if (!normalized.ok) return undefined;
    const shellVariables = runRuntimeGuardCore(
      bin,
      "variables",
      { command: normalized.value },
      variablesFromGuardCoreResponse,
      runOptions,
    );
    if (!shellVariables.ok) return undefined;
    const segments = runRuntimeGuardCore(
      bin,
      "segments",
      { command: normalized.value },
      segmentsFromGuardCoreResponse,
      runOptions,
    );
    if (!segments.ok) return undefined;

    // Server context pre-filter: a cd/pushd/popd makes the declared cwd and repo
    // search root unresolvable, so `cd /repo && grep -r foo .` cannot sneak past.
    const workingDirectoryChanged = containsWorkingDirectoryChange(normalized.value);
    const workingDirectory = workingDirectoryChanged ? null : scope.workingDirectory;
    const repoSearchRoot = workingDirectoryChanged ? null : scope.repoSearchRoot;

    for (const segment of segments.value) {
      const matched = runRuntimeGuardCore(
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
        nullableStringFromGuardCoreResponse,
        runOptions,
      );
      if (!matched.ok) return undefined;
      if (matched.value !== null) {
        return { block: true, reason: buildBroadScanBlockReason(matched.value) };
      }
    }
    return undefined;
  };
}
