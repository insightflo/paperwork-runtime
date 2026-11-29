// server/src/services/tool-hygiene-core-client.ts
//
// [목적] crates/tool-hygiene-core Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "./rust-binary-resolver.js";
import { createRustResultMemo, rustMemoKey, type RustResultMemo } from "./rust-result-memo.js";

const TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const TOOL_PURE_RESULT_MEMO = createRustResultMemo({
  ttlMs: 30_000,
  maxEntries: 128,
  maxKeyChars: 8 * 1024,
});

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => T | null,
  memo?: RustResultMemo,
): T {
  const bin = resolveRustBinary("PAPERCLIP_TOOL_HYGIENE_CORE_BIN", "tool-hygiene-core", "paperclip-tool-hygiene-core");
  const input = JSON.stringify(payload);
  const memoKey = memo === undefined ? null : rustMemoKey(bin, subcommand, input);
  if (memo !== undefined && memoKey !== null) {
    const cached = memo.get<T>(memoKey);
    if (cached !== undefined) return cached;
  }
  const result = spawnSync(bin, [subcommand], {
    input,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER_BYTES,
    timeout: TIMEOUT_MS,
  });
  if (result.error) {
    throw new Error(`[tool-hygiene-core] spawn_error (${subcommand}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim();
    const exitStatus = result.status ?? result.signal ?? "signal";
    throw new Error(`[tool-hygiene-core] exit_${exitStatus} (${subcommand})${stderr ? `: ${stderr.slice(-512)}` : ""}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    throw new Error(`[tool-hygiene-core] bad_json (${subcommand})`);
  }
  const shaped = validateShape(parsed);
  if (shaped === null) {
    throw new Error(`[tool-hygiene-core] bad_shape (${subcommand})`);
  }
  if (memo !== undefined && memoKey !== null) memo.set(memoKey, shaped);
  return shaped;
}

/**
 * [목적] UTF-16 문자열에 lone surrogate(상·하위 쌍이 어긋난 서러게이트)가 있는지 검사한다.
 * [주의] tool-hygiene strict 경로에서는 사용하지 않지만 bot-governance-rust-client 가
 *   입력 검증에 재사용하므로 export 를 유지한다.
 */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1; // 유효한 쌍 — 하위 서러게이트를 다시 검사하지 않는다
      } else {
        return true;
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const asString = (r: unknown): string | null => (typeof r === "string" ? r : null);
const asBoolean = (r: unknown): boolean | null => (typeof r === "boolean" ? r : null);

function asSurfaceChanged(r: unknown): { changed: boolean; currentFingerprint: string } | null {
  if (typeof r !== "object" || r === null || Array.isArray(r)) return null;
  const v = r as { changed?: unknown; currentFingerprint?: unknown };
  return typeof v.changed === "boolean" && typeof v.currentFingerprint === "string"
    ? { changed: v.changed, currentFingerprint: v.currentFingerprint }
    : null;
}

/** compute-agent-tool-fingerprint — payload 는 TS 입력 객체 그 자체다. */
export function computeAgentToolFingerprintViaRust(input: unknown): string {
  return runRustStrict("compute-agent-tool-fingerprint", input, asString);
}

/** has-tool-surface-changed — TS (previousFingerprint, currentInput) 를 객체로 감싼 payload. */
export function hasToolSurfaceChangedViaRust(
  previousFingerprint: unknown,
  currentInput: unknown,
): { changed: boolean; currentFingerprint: string } {
  return runRustStrict(
    "has-tool-surface-changed",
    { previousFingerprint, currentInput },
    asSurfaceChanged,
  );
}

/** normalize-tool-error-signature — payload {text}. Rust 는 비문자열 text 를 exit 1 로 거절. */
export function normalizeToolErrorSignatureViaRust(text: string): string {
  return runRustStrict("normalize-tool-error-signature", { text }, asString, TOOL_PURE_RESULT_MEMO);
}

/** tool-error-signature-key — TS private signatureKey 의 시임. payload {tool, status, error}. */
export function toolErrorSignatureKeyViaRust(
  tool: unknown,
  status: unknown,
  error: string,
): string {
  return runRustStrict("tool-error-signature-key", { tool, status, error }, asString, TOOL_PURE_RESULT_MEMO);
}

/** condense-tool-error-text — TS private condenseErrorText 의 시임. payload {error, count}. */
export function condenseToolErrorTextViaRust(error: string, count: number): string {
  return runRustStrict("condense-tool-error-text", { error, count }, asString);
}

/** is-sensitive-tool-env-key — payload {key}. */
export function isSensitiveToolEnvKeyViaRust(key: string): boolean {
  return runRustStrict("is-sensitive-tool-env-key", { key }, asBoolean, TOOL_PURE_RESULT_MEMO);
}
