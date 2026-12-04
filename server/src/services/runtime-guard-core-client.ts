// server/src/services/runtime-guard-core-client.ts
//
// [목적] crates/runtime-guard-core Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveRustBinary } from "./rust-binary-resolver.js";

const GUARD_CORE_TIMEOUT_MS = 10_000;
const GUARD_CORE_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const GUARD_CORE_TMP_PREFIX = "paperclip-runtime-guard-";
const GUARD_CORE_TMP_STALE_MS = 30_000;
const GUARD_CORE_TMP_CLEANUP_INTERVAL_MS = 30_000;

let lastGuardCoreTmpCleanupAtMs = 0;

export function cleanupStaleRuntimeGuardInputDirs(rootDir: string, nowMs: number): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(GUARD_CORE_TMP_PREFIX)) continue;
    const fullPath = path.join(rootDir, entry.name);
    try {
      const stat = statSync(fullPath);
      if (nowMs - stat.mtimeMs < GUARD_CORE_TMP_STALE_MS) continue;
      rmSync(fullPath, { recursive: true, force: true });
    } catch {}
  }
}

function cleanupStaleRuntimeGuardInputDirsThrottled(): void {
  const nowMs = Date.now();
  if (lastGuardCoreTmpCleanupAtMs !== 0 && nowMs - lastGuardCoreTmpCleanupAtMs < GUARD_CORE_TMP_CLEANUP_INTERVAL_MS) return;
  lastGuardCoreTmpCleanupAtMs = nowMs;
  cleanupStaleRuntimeGuardInputDirs(tmpdir(), nowMs);
}

type RustOutcome<T> = {
  readonly ok: true;
  readonly value: T;
};

type RustShellSegment = {
  readonly command: string;
  readonly stdinFromPipe: boolean;
};

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => RustOutcome<T> | null,
): T {
  const bin = resolveRustBinary("PAPERWORK_RUNTIME_GUARD_CORE_BIN", "runtime-guard-core", "paperwork-runtime-guard-core");
  cleanupStaleRuntimeGuardInputDirsThrottled();
  let inputDir: string;
  try {
    inputDir = mkdtempSync(path.join(tmpdir(), GUARD_CORE_TMP_PREFIX));
  } catch (error) {
    throw new Error(`[runtime-guard-core] mkdtemp_error (${subcommand}): ${(error as Error).message}`);
  }
  try {
    const inputPath = path.join(inputDir, "input.json");
    try {
      writeFileSync(inputPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      throw new Error(`[runtime-guard-core] input_write_error (${subcommand}): ${(error as Error).message}`);
    }
    const spawnOptions = {
      encoding: "utf8" as const,
      maxBuffer: GUARD_CORE_MAX_BUFFER_BYTES,
      timeout: GUARD_CORE_TIMEOUT_MS,
    };
    let result = spawnSync(bin, [subcommand, "--input-file", inputPath], spawnOptions);
    // Local prebuilt release binaries can predate --input-file. Keep Rust as the
    // SSOT but use its legacy stdin transport only for that exact old-binary signature.
    if (result.status !== 0 && String(result.stderr ?? "").includes("bad stdin json: EOF while parsing a value")) {
      result = spawnSync(bin, [subcommand], { ...spawnOptions, input: JSON.stringify(payload) });
    }
    if (result.error) {
      throw new Error(`[runtime-guard-core] spawn_error (${subcommand}): ${result.error.message}`);
    }
    if (result.status !== 0) {
      const stderr = String(result.stderr ?? "").trim();
      const exitStatus = result.status ?? result.signal ?? "signal";
      throw new Error(`[runtime-guard-core] exit_${exitStatus} (${subcommand})${stderr ? `: ${stderr.slice(-512)}` : ""}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(result.stdout));
    } catch {
      throw new Error(`[runtime-guard-core] bad_json (${subcommand})`);
    }
    const shaped = validateShape(parsed);
    if (shaped === null) {
      throw new Error(`[runtime-guard-core] bad_shape (${subcommand})`);
    }
    return shaped.value;
  } finally {
    try {
      rmSync(inputDir, { recursive: true, force: true });
    } catch {}
  }
}

function nullableStringFromResponse(response: unknown): RustOutcome<string | null> | null {
  return typeof response === "string" || response === null
    ? { ok: true, value: response }
    : null;
}

function stringFromResponse(response: unknown): RustOutcome<string> | null {
  return typeof response === "string" ? { ok: true, value: response } : null;
}

function segmentsFromResponse(response: unknown): RustOutcome<readonly RustShellSegment[]> | null {
  if (!Array.isArray(response)) return null;
  const segments: RustShellSegment[] = [];
  for (const item of response) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (typeof record.command !== "string" || typeof record.stdinFromPipe !== "boolean") return null;
    segments.push({ command: record.command, stdinFromPipe: record.stdinFromPipe });
  }
  return { ok: true, value: segments };
}

function variablesFromResponse(response: unknown): RustOutcome<ReadonlyMap<string, string>> | null {
  if (typeof response !== "object" || response === null || Array.isArray(response)) return null;
  const entries = Object.entries(response as Record<string, unknown>);
  if (!entries.every(([, value]) => typeof value === "string")) return null;
  return { ok: true, value: new Map(entries as [string, string][]) };
}

/** extract-command — extractRuntimeCommand 의 Rust SSOT 실행. */
export function extractRuntimeCommandViaRust(
  adapterType: string,
  line: string,
): string | null {
  return runRustStrict("extract-command", { adapterType, line }, nullableStringFromResponse);
}

/** broad-scan 입력 — runtime-broad-scan-command-policy.ts 의 RuntimeBroadScanCommandInput 과 동형. */
export interface RuntimeGuardBroadScanInput {
  readonly command: string;
  readonly allowedPaths: readonly string[];
  readonly allowedDirectories: readonly string[];
  readonly workingDirectory?: string | null;
  readonly repoSearchRoot?: string | null;
  readonly shellVariables: ReadonlyMap<string, string>;
  readonly stdinFromPipe?: boolean;
}

/** broad-scan — findRuntimeBroadScanCommand 의 Rust SSOT 실행. shellVariables Map 은 JSON 객체로 변환한다. */
export function findRuntimeBroadScanCommandViaRust(
  input: RuntimeGuardBroadScanInput,
): string | null {
  const payload = {
    command: input.command,
    allowedPaths: [...input.allowedPaths],
    allowedDirectories: [...input.allowedDirectories],
    workingDirectory: input.workingDirectory ?? null,
    repoSearchRoot: input.repoSearchRoot ?? null,
    shellVariables: Object.fromEntries(input.shellVariables),
    stdinFromPipe: input.stdinFromPipe ?? false,
  };
  return runRustStrict("broad-scan", payload, nullableStringFromResponse);
}

export function normalizeRuntimeShellCommandViaRust(command: string): string {
  return runRustStrict("normalize", { command }, stringFromResponse);
}

export function splitRuntimeShellSegmentsViaRust(command: string): readonly RustShellSegment[] {
  return runRustStrict("segments", { command }, segmentsFromResponse);
}

export function extractShellVariableAssignmentsViaRust(command: string): ReadonlyMap<string, string> {
  return runRustStrict("variables", { command }, variablesFromResponse);
}
