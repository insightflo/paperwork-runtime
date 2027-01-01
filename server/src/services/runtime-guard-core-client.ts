// server/src/services/runtime-guard-core-client.ts
//
// [목적] crates/runtime-guard-core Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
import { readdirSync, rmSync, statSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  nullableStringFromGuardCoreResponse,
  runRuntimeGuardCore,
  segmentsFromGuardCoreResponse,
  stringFromGuardCoreResponse,
  variablesFromGuardCoreResponse,
  type RuntimeGuardShellSegment,
} from "@paperwork/adapter-utils/runtime-guard-core";
import { resolveRustBinary } from "./rust-binary-resolver.js";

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

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => { readonly ok: true; readonly value: T } | null,
): T {
  const bin = resolveRustBinary("PAPERWORK_RUNTIME_GUARD_CORE_BIN", "runtime-guard-core", "paperwork-runtime-guard-core");
  cleanupStaleRuntimeGuardInputDirsThrottled();
  const outcome = runRuntimeGuardCore(bin, subcommand, payload, validateShape, { tmpPrefix: GUARD_CORE_TMP_PREFIX });
  if (outcome.ok) return outcome.value;
  if (outcome.kind === "exit_error") {
    throw new Error(`[runtime-guard-core] exit_${outcome.exitStatus ?? "signal"} (${subcommand})${outcome.message ? `: ${outcome.message}` : ""}`);
  }
  if (outcome.kind === "bad_json" || outcome.kind === "bad_shape") {
    throw new Error(`[runtime-guard-core] ${outcome.kind} (${subcommand})`);
  }
  throw new Error(`[runtime-guard-core] ${outcome.kind} (${subcommand}): ${outcome.message}`);
}

/** extract-command — extractRuntimeCommand 의 Rust SSOT 실행. */
export function extractRuntimeCommandViaRust(
  adapterType: string,
  line: string,
): string | null {
  return runRustStrict("extract-command", { adapterType, line }, nullableStringFromGuardCoreResponse);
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
  return runRustStrict("broad-scan", payload, nullableStringFromGuardCoreResponse);
}

export function normalizeRuntimeShellCommandViaRust(command: string): string {
  return runRustStrict("normalize", { command }, stringFromGuardCoreResponse);
}

export function splitRuntimeShellSegmentsViaRust(command: string): readonly RuntimeGuardShellSegment[] {
  return runRustStrict("segments", { command }, segmentsFromGuardCoreResponse);
}

export function extractShellVariableAssignmentsViaRust(command: string): ReadonlyMap<string, string> {
  return runRustStrict("variables", { command }, variablesFromGuardCoreResponse);
}
