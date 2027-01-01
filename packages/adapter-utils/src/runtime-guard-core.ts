// Shared transport, binary resolver, and response shape validators for the Rust
// `runtime-guard-core` SSOT binary used by both `@paperwork/server` (strict/fail-closed)
// and `@paperwork/adapter-pi-local` (fail-open pre-execution guard).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RUNTIME_GUARD_CORE_ENV_KEYS = [
  "PAPERWORK_RUNTIME_GUARD_CORE_BIN",
  "PAPERCLIP_RUNTIME_GUARD_CORE_BIN",
] as const;

export const RUNTIME_GUARD_CORE_BINARY_NAMES = [
  "paperwork-runtime-guard-core",
  "paperclip-runtime-guard-core",
] as const;

export const RUNTIME_GUARD_CORE_TIMEOUT_MS = 10_000;
export const RUNTIME_GUARD_CORE_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
export const RUNTIME_GUARD_CORE_LEGACY_STDIN_EOF_ERROR = "bad stdin json: EOF while parsing a value";

// 3 levels up from packages/adapter-utils/{src|dist}/ -> repository root.
const DEFAULT_REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

export type RuntimeGuardCoreErrorKind =
  | "mkdtemp_error"
  | "input_write_error"
  | "spawn_error"
  | "exit_error"
  | "bad_json"
  | "bad_shape";

export type RuntimeGuardCoreOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
    readonly ok: false;
    readonly kind: RuntimeGuardCoreErrorKind;
    readonly message: string;
    readonly exitStatus?: number | string;
  };

export interface RuntimeGuardShellSegment {
  readonly command: string;
  readonly stdinFromPipe: boolean;
}

export interface RunRuntimeGuardCoreOptions {
  readonly tmpPrefix?: string;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

/** Ported verbatim from server/src/services/runtime-broad-scan-context.ts. */
export function containsWorkingDirectoryChange(command: string): boolean {
  return /(^|[\s;(])(cd|pushd|popd)\s/i.test(command);
}

/**
 * Resolves the `runtime-guard-core` binary path (fail-open: returns `null` when
 * nothing resolves or an env override is invalid/relative/contains NUL).
 * Order: env overrides -> crates/runtime-guard-core/target/release -> target/release -> target/debug.
 */
export function resolveRuntimeGuardCoreBinary(
  env: Record<string, string | undefined> = process.env,
  repoRoot: string = DEFAULT_REPO_ROOT,
): string | null {
  for (const key of RUNTIME_GUARD_CORE_ENV_KEYS) {
    const configured = env[key];
    if (configured !== undefined && configured.trim() !== "") {
      return path.isAbsolute(configured) && !configured.includes("\0") ? configured : null;
    }
  }
  const baseDirs = [
    path.join(repoRoot, "crates", "runtime-guard-core", "target", "release"),
    path.join(repoRoot, "target", "release"),
    path.join(repoRoot, "target", "debug"),
  ];
  for (const baseDir of baseDirs) {
    for (const name of RUNTIME_GUARD_CORE_BINARY_NAMES) {
      const candidate = path.join(baseDir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Runs one `runtime-guard-core` subcommand using `mkdtemp` + `input.json` (0o600) +
 * `--input-file`, falling back to legacy stdin only for old prebuilt binaries whose
 * stderr matches `RUNTIME_GUARD_CORE_LEGACY_STDIN_EOF_ERROR`.
 */
export function runRuntimeGuardCore<T>(
  bin: string,
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => { readonly ok: true; readonly value: T } | null,
  options: RunRuntimeGuardCoreOptions = {},
): RuntimeGuardCoreOutcome<T> {
  const tmpPrefix = options.tmpPrefix ?? "paperwork-runtime-guard-";
  const timeoutMs = options.timeoutMs ?? RUNTIME_GUARD_CORE_TIMEOUT_MS;
  const maxBufferBytes = options.maxBufferBytes ?? RUNTIME_GUARD_CORE_MAX_BUFFER_BYTES;

  let inputDir: string;
  try {
    inputDir = mkdtempSync(path.join(tmpdir(), tmpPrefix));
  } catch (error) {
    return { ok: false, kind: "mkdtemp_error", message: (error as Error).message };
  }
  try {
    const inputPath = path.join(inputDir, "input.json");
    const serialized = JSON.stringify(payload);
    try {
      writeFileSync(inputPath, serialized, { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      return { ok: false, kind: "input_write_error", message: (error as Error).message };
    }
    const spawnOptions = {
      encoding: "utf8" as const,
      maxBuffer: maxBufferBytes,
      timeout: timeoutMs,
    };
    let result = spawnSync(bin, [subcommand, "--input-file", inputPath], spawnOptions);
    if (result.status !== 0 && String(result.stderr ?? "").includes(RUNTIME_GUARD_CORE_LEGACY_STDIN_EOF_ERROR)) {
      result = spawnSync(bin, [subcommand], { ...spawnOptions, input: serialized });
    }
    if (result.error) {
      return { ok: false, kind: "spawn_error", message: result.error.message };
    }
    if (result.status !== 0) {
      const stderr = String(result.stderr ?? "").trim();
      const exitStatus = result.status ?? result.signal ?? "signal";
      return { ok: false, kind: "exit_error", exitStatus, message: stderr ? stderr.slice(-512) : "" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(result.stdout));
    } catch {
      return { ok: false, kind: "bad_json", message: "" };
    }
    const shaped = validateShape(parsed);
    if (shaped === null) {
      return { ok: false, kind: "bad_shape", message: "" };
    }
    return shaped;
  } finally {
    try {
      rmSync(inputDir, { recursive: true, force: true });
    } catch {}
  }
}

export function stringFromGuardCoreResponse(response: unknown): { readonly ok: true; readonly value: string } | null {
  return typeof response === "string" ? { ok: true, value: response } : null;
}

export function nullableStringFromGuardCoreResponse(
  response: unknown,
): { readonly ok: true; readonly value: string | null } | null {
  return typeof response === "string" || response === null
    ? { ok: true, value: response }
    : null;
}

export function segmentsFromGuardCoreResponse(
  response: unknown,
): { readonly ok: true; readonly value: readonly RuntimeGuardShellSegment[] } | null {
  if (!Array.isArray(response)) return null;
  const segments: RuntimeGuardShellSegment[] = [];
  for (const item of response) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (typeof record.command !== "string" || typeof record.stdinFromPipe !== "boolean") return null;
    segments.push({ command: record.command, stdinFromPipe: record.stdinFromPipe });
  }
  return { ok: true, value: segments };
}

export function variablesFromGuardCoreResponse(
  response: unknown,
): { readonly ok: true; readonly value: ReadonlyMap<string, string> } | null {
  if (typeof response !== "object" || response === null || Array.isArray(response)) return null;
  const entries = Object.entries(response as Record<string, unknown>);
  if (!entries.every(([, value]) => typeof value === "string")) return null;
  return { ok: true, value: new Map(entries as [string, string][]) };
}
