// server/src/services/heartbeat-core-client-s2a.ts
//
// [목적] crates/heartbeat-core Stage 2A 서브커맨드의 동기(sync) Rust SSOT Node 브리지.
//   - stability-env (env 노브 8종 번들) / stability-compute (advisory·step-aware·signals)
//     → heartbeat-stability.ts
//   - run-context (readNonEmptyString·taskKey·fallbackAttempt·agentNameKey·sameTaskScope
//     5종 번들) → heartbeat-run-context.ts
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { toPaperworkEnvKey } from "@paperclipai/shared/env-compat";
import { resolveRustBinary } from "./rust-binary-resolver.js";
import { createRustResultMemo, rustMemoKey, type RustResultMemo } from "./rust-result-memo.js";

const S2A_TIMEOUT_MS = 10_000;
const S2A_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const S2A_PURE_RESULT_MEMO = createRustResultMemo({
  ttlMs: 10_000,
  maxEntries: 192,
  maxKeyChars: 8 * 1024,
});
const STABILITY_PROCESS_ENV_KEYS = [
  "PAPERCLIP_QA_STEP_ACTIVE_EXECUTION_TIMEOUT_MS",
  "PAPERCLIP_RUNAWAY_LOG_LIMIT_BYTES",
  "PAPERCLIP_ADAPTER_FAILED_TRANSIENT_RETRY_MAX_SEC",
  "PAPERCLIP_NO_PROGRESS_ADVISORY_THRESHOLD",
  "PAPERCLIP_NO_PROGRESS_AUTO_BLOCK_THRESHOLD",
  "PAPERCLIP_NO_PROGRESS_WINDOW_SEC",
  "PAPERCLIP_PROVIDER_403_RETRY_DELAYS_MIN",
  "PAPERCLIP_PROVIDER_403_RETRY_REASON_CODES",
] as const;

type MemoOptions = { cache: RustResultMemo; extraKey?: string };

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => T | null,
  memo?: MemoOptions,
): T {
  const bin = resolveRustBinary("PAPERCLIP_HEARTBEAT_CORE_BIN", "heartbeat-core", "paperclip-heartbeat-core");
  let input: string;
  try {
    input = JSON.stringify(payload);
  } catch (err) {
    throw new Error(`[heartbeat-core] serialize_error (${subcommand}): ${err instanceof Error ? err.message : String(err)}`);
  }
  const memoKey = memo === undefined ? null : rustMemoKey(bin, subcommand, input, memo.extraKey ?? "");
  if (memo !== undefined && memoKey !== null) {
    const cached = memo.cache.get<T>(memoKey);
    if (cached !== undefined) return cached;
  }
  const result = spawnSync(bin, [subcommand], {
    input,
    encoding: "utf8",
    maxBuffer: S2A_MAX_BUFFER_BYTES,
    timeout: S2A_TIMEOUT_MS,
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
  if (memo !== undefined && memoKey !== null) memo.cache.set(memoKey, shaped);
  return shaped;
}

type JsonObj = Record<string, unknown>;
const isObj = (v: unknown): v is JsonObj => typeof v === "object" && v !== null && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStringOrNull = (v: unknown): v is string | null => typeof v === "string" || v === null;
const isNumArray = (v: unknown): v is number[] => Array.isArray(v) && v.every(isFiniteNum);
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((i) => typeof i === "string");

/** stability-env 번들 — 8개 env 리졸버가 필요한 키만 골라 쓴다(함수당 최대 스폰 1회(단기 memo hit 시 0회)). */
export type StabilityEnvBundle = {
  qaStepActiveExecutionTimeoutMs: number;
  runawayLogLimitBytes: number;
  adapterFailedTransientRetryMaxSec: number;
  noProgressAdvisoryThreshold: number;
  noProgressAutoBlockThreshold: number;
  noProgressWindowMs: number;
  provider403RetryDelaysMin: number[];
  provider403ReasonCodes: string[];
};

function asStabilityEnvBundle(r: unknown): StabilityEnvBundle | null {
  if (!isObj(r)) return null;
  if (!isFiniteNum(r.qaStepActiveExecutionTimeoutMs) || !isFiniteNum(r.runawayLogLimitBytes)
    || !isFiniteNum(r.adapterFailedTransientRetryMaxSec) || !isFiniteNum(r.noProgressAdvisoryThreshold)
    || !isFiniteNum(r.noProgressAutoBlockThreshold) || !isFiniteNum(r.noProgressWindowMs)
    || !isNumArray(r.provider403RetryDelaysMin) || !isStrArray(r.provider403ReasonCodes)) {
    return null;
  }
  return r as unknown as StabilityEnvBundle;
}

/**
 * stability-env — payload {env?, adapterConfig?}. env === process.env 이면 키를 아예 빼서
 *   Rust 가 자식의 실제 env 를 읽게 한다(스폰 상속으로 부모와 동일).
 */
export function stabilityEnvViaRust(input: { env: unknown; adapterConfig?: unknown }): StabilityEnvBundle {
  const payload: JsonObj = {};
  if (input.env !== process.env) payload.env = input.env;
  if (input.adapterConfig !== undefined) payload.adapterConfig = input.adapterConfig;
  const extraKey = input.env === process.env
    ? JSON.stringify(
        STABILITY_PROCESS_ENV_KEYS.flatMap((key) => [
          process.env[toPaperworkEnvKey(key)],
          process.env[key],
        ]),
      )
    : "";
  return runRustStrict("stability-env", payload, asStabilityEnvBundle, {
    cache: S2A_PURE_RESULT_MEMO,
    extraKey,
  });
}

/** stability-compute — resolveRunawayAdvisorySoftBytes. step:{} 는 Rust 계약상 필수라 채운다. */
export function runawayAdvisorySoftBytesViaRust(runawayLogLimitBytes: unknown): number {
  return runRustStrict("stability-compute", { runawayLogLimitBytes, step: {} }, (r) => {
    if (!isObj(r)) return null;
    const value = r.runawayAdvisorySoftBytes;
    return isFiniteNum(value) ? value : null;
  }, { cache: S2A_PURE_RESULT_MEMO, extraKey: "runawayAdvisorySoftBytes" });
}

/**
 * stability-compute — resolveStepAwareActiveExecutionTimeoutMs.
 *   Rust wire 계약상 undefined 는 키 부재로, NaN/Infinity 는 JSON null 로 표현된다.
 *   서비스 공개 시그니처는 number 지만 원래 TS 계약도 경계 입력에서 undefined·NaN·원시 base 를
 *   그대로 돌려줄 수 있으므로, 여기서는 값 재계산 없이 wire 표현만 JS 값으로 복원한다.
 */
export function stepAwareActiveExecutionTimeoutMsViaRust(input: {
  baseMs: unknown;
  contract: unknown;
  qaStepActiveExecutionTimeoutMs: unknown;
}): unknown {
  return runRustStrict("stability-compute", { ...input, step: {} }, (r) => {
    if (!isObj(r)) return null;
    if (!("stepAwareTimeoutMs" in r)) return undefined;
    const value = r.stepAwareTimeoutMs;
    return value === null ? Number.NaN : value;
  }, { cache: S2A_PURE_RESULT_MEMO, extraKey: "stepAwareActiveExecutionTimeoutMs" });
}

/** stability-compute — stepTimeoutSignalsFromStep. */
export function stepTimeoutSignalsViaRust(step: unknown): { stepTimeoutSeconds: number; isQaStep: boolean } {
  return runRustStrict("stability-compute", { step }, (r) => {
    const s = isObj(r) ? r.stepTimeoutSignals : undefined;
    return isObj(s) && isFiniteNum(s.stepTimeoutSeconds) && typeof s.isQaStep === "boolean"
      ? { stepTimeoutSeconds: s.stepTimeoutSeconds, isQaStep: s.isQaStep }
      : null;
  }, { cache: S2A_PURE_RESULT_MEMO, extraKey: "stepTimeoutSignals" });
}

/** run-context 번들 — 5개 순수 헬퍼가 필요한 키만 골라 쓴다(함수당 최대 스폰 1회(단기 memo hit 시 0회)). */
export type RunContextBundle = {
  readNonEmptyString: string | null;
  taskKey: string | null;
  fallbackAttempt: number;
  agentNameKey: string | null;
  sameTaskScope: boolean;
};

function asRunContextBundle(r: unknown): RunContextBundle | null {
  if (!isObj(r)) return null;
  if (!isStringOrNull(r.readNonEmptyString) || !isStringOrNull(r.taskKey)
    || !isFiniteNum(r.fallbackAttempt) || !isStringOrNull(r.agentNameKey)
    || typeof r.sameTaskScope !== "boolean") {
    return null;
  }
  return r as unknown as RunContextBundle;
}

/** run-context — payload {value?, contextSnapshot?, payload?, contextRaw?, agentName?, left?, right?}. */
export function runContextViaRust(input: {
  value?: unknown;
  contextSnapshot?: unknown;
  payload?: unknown;
  contextRaw?: unknown;
  agentName?: unknown;
  left?: unknown;
  right?: unknown;
}): RunContextBundle {
  return runRustStrict("run-context", input, asRunContextBundle, { cache: S2A_PURE_RESULT_MEMO });
}
