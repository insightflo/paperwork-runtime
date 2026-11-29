// server/src/services/heartbeat-core-client.ts
//
// [목적] crates/heartbeat-core Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "./rust-binary-resolver.js";
import type { HeartbeatFailureClassification } from "./heartbeat-failure-classification.js";
import type { CodexAuthAutoBlockInfo } from "./heartbeat-codex-auth-classification.js";

const HB_TIMEOUT_MS = 10_000;
const HB_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => T | null,
): T {
  const bin = resolveRustBinary("PAPERCLIP_HEARTBEAT_CORE_BIN", "heartbeat-core", "paperclip-heartbeat-core");
  let input: string;
  try {
    input = JSON.stringify(payload);
  } catch (err) {
    throw new Error(`[heartbeat-core] serialize_error (${subcommand}): ${err instanceof Error ? err.message : String(err)}`);
  }
  const result = spawnSync(bin, [subcommand], {
    input,
    encoding: "utf8",
    maxBuffer: HB_MAX_BUFFER_BYTES,
    timeout: HB_TIMEOUT_MS,
  });
  if (result.error) {
    throw new Error(`[heartbeat-core] spawn_error (${subcommand}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim();
    throw new Error(stderr || `[heartbeat-core] exit_${result.status ?? "signal"} (${subcommand})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    throw new Error(`[heartbeat-core] bad_json (${subcommand})`);
  }
  const shaped = validateShape(parsed);
  if (shaped === null) {
    throw new Error(`[heartbeat-core] bad_shape (${subcommand})`);
  }
  return shaped;
}

// heartbeat-failure-classification.ts HeartbeatFailureClassification["category"] 집합과
// 같은 목록 — Rust 포트도 같은 집합만 낸다.
const FAILURE_CATEGORIES: ReadonlySet<string> = new Set([
  "timeout",
  "cancelled",
  "overload",
  "quota",
  "auth",
  "command",
  "adapter",
]);

function isFailureClassification(value: unknown): value is HeartbeatFailureClassification {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Partial<HeartbeatFailureClassification>;
  return typeof v.category === "string" && FAILURE_CATEGORIES.has(v.category)
    && typeof v.reasonCode === "string"
    && typeof v.summary === "string"
    && Array.isArray(v.fallbackCandidates)
    && v.fallbackCandidates.every((item) => typeof item === "string");
}

function isCodexAuthAutoBlockInfo(value: unknown): value is CodexAuthAutoBlockInfo {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Partial<CodexAuthAutoBlockInfo>;
  return typeof v.reasonCode === "string"
    && (typeof v.authErrorCode === "string" || v.authErrorCode === null);
}

export type SessionResetRustBundle = {
  hasQaReworkContract: boolean;
  shouldReset: boolean;
  reason: string | null;
};

function isSessionResetBundle(value: unknown): value is SessionResetRustBundle {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Partial<SessionResetRustBundle>;
  return typeof v.hasQaReworkContract === "boolean"
    && typeof v.shouldReset === "boolean"
    && (typeof v.reason === "string" || v.reason === null);
}

export type OutputValidationRustResponse = {
  gate: boolean;
  stepRequires?: boolean;
};

function isOutputValidationResponse(value: unknown): value is OutputValidationRustResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Partial<OutputValidationRustResponse>;
  if (typeof v.gate !== "boolean") return false;
  return v.stepRequires === undefined || typeof v.stepRequires === "boolean";
}

/** classify-run-failure. payload 는 분류 입력 객체 그 자체다. */
export function classifyHeartbeatRunFailureViaRust(input: unknown): HeartbeatFailureClassification {
  return runRustStrict("classify-run-failure", input, (r) =>
    isFailureClassification(r) ? r : null);
}

/** run-failure-text. */
export function heartbeatRunFailureTextViaRust(input: unknown): string {
  return runRustStrict("run-failure-text", input, (r) =>
    typeof r === "string" ? r : null);
}

/** contains-tool-limit-failure. payload 는 heartbeatRuns 행(관련 키만 읽힌다). */
export function containsToolLimitLifecycleFailureViaRust(run: unknown): boolean {
  return runRustStrict("contains-tool-limit-failure", run, (r) =>
    typeof r === "boolean" ? r : null);
}

/** detect-codex-auth-failure. JSON null(미검출)은 { value: null } 의 정상 결과다. */
export function detectCodexAuthFailureForAutoBlockViaRust(
  input: unknown,
): { value: CodexAuthAutoBlockInfo | null } {
  return runRustStrict("detect-codex-auth-failure", input, (r) => {
    if (r === null) return { value: null };
    return isCodexAuthAutoBlockInfo(r) ? { value: r } : null;
  });
}

/** session-reset — hasQaReworkContract / shouldReset / reason 번들. */
export function sessionResetViaRust(contextSnapshot: unknown): SessionResetRustBundle {
  return runRustStrict("session-reset", { contextSnapshot }, (r) =>
    isSessionResetBundle(r) ? r : null);
}

/** output-validation — gate + stepRequires 번들. */
export function outputValidationViaRust(payload: {
  issue: unknown;
  stepRunRequiresWorkProduct?: unknown;
  metadata?: unknown;
}): OutputValidationRustResponse {
  return runRustStrict("output-validation", payload, (r) =>
    isOutputValidationResponse(r) ? r : null);
}
