// server/src/services/heartbeat-core-client-s2b.ts
//
// [목적] crates/heartbeat-core Stage 2B 서브커맨드의 동기(sync) Rust SSOT Node 브리지.
//   - session-reset: heartbeat-session-reset.ts 3종(hasWorkflowQaReworkContract /
//     shouldResetTaskSessionForWake / describeSessionResetReason)을 한 번에 계산
//   - output-validation: heartbeat-output-validation.ts 2종
//     (canApplyMissingWorkProductRegistrationGate / resolveStepRunRequiresWorkProduct)
//   - progress-evidence: heartbeat-stability.ts hasRunProgressEvidence
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "./rust-binary-resolver.js";

const HB_TIMEOUT_MS = 10_000;
const HB_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => T | null,
): T {
  const bin = resolveRustBinary("PAPERCLIP_HEARTBEAT_CORE_BIN", "heartbeat-core", "paperclip-heartbeat-core");
  const result = spawnSync(bin, [subcommand], {
    input: JSON.stringify(payload),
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

/** No-op kept only for backwards test-import compatibility. */
export function resetHeartbeatCoreS2bFallbackWarningsForTests(): void {}

// --- session-reset ---------------------------------------------------------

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

/** session-reset 시임. contextSnapshot(null/undefined 포함)을 그대로 payload 로 보낸다. */
export function sessionResetViaRust(contextSnapshot: unknown): SessionResetRustBundle {
  return runRustStrict("session-reset", { contextSnapshot }, (r) =>
    isSessionResetBundle(r) ? r : null);
}

// --- output-validation -------------------------------------------------------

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

/**
 * output-validation 시임. metadata 3상 판정에는 gate 계산에 영향을 줄 수 없는 빈 issue({})를
 *   서비스 호출부가 실어 보낸다. stepRequires 의 absent(undefined) 는 "미스탬프"의 정상 결과다.
 */
export function outputValidationViaRust(payload: {
  issue: unknown;
  stepRunRequiresWorkProduct?: unknown;
  metadata?: unknown;
}): OutputValidationRustResponse {
  return runRustStrict("output-validation", payload, (r) =>
    isOutputValidationResponse(r) ? r : null);
}

// --- progress-evidence -------------------------------------------------------

function wireDateOrEpochMs(value: unknown): unknown {
  if (!(value instanceof Date)) return value;
  const ms = value.getTime();
  // JSON 은 NaN 을 실수로 운반할 수 없다. Rust 의 ms() 는 비숫자를 NaN 비교로 처리하므로
  // 무효 Date 는 null(결측)이 아니라 비숫자 sentinel 로 보내 "값은 있지만 비교 불가"를 유지한다.
  return Number.isFinite(ms) ? ms : "NaN";
}

function wireSetOrRaw(value: unknown): unknown {
  return value instanceof Set ? Array.from(value) : value;
}

/**
 * progress-evidence 시임. TS 공개 계약의 ReadonlySet/Date 만 JSON-wire(Set→배열,
 *   유효 Date→epoch ms)로 변환하고, 그 외 값은 판단하지 않고 Rust 계약에 그대로 맡긴다.
 *   결측·비배열·비숫자 입력의 throw/false 판정은 TS 재구현이 아니라 Rust 가 수행한다.
 */
export function hasRunProgressEvidenceViaRust(input: {
  run: { id: unknown; startedAt: unknown; finishedAt: unknown; createdAt: unknown };
  workProductRunIds: unknown;
  transitionRunIds: unknown;
  agentCommentTimestamps: unknown;
}): boolean {
  const run = input.run;
  const agentCommentTimestamps = input.agentCommentTimestamps;
  return runRustStrict(
    "progress-evidence",
    {
      run: typeof run === "object" && run !== null
        ? {
          id: run.id,
          startedAt: wireDateOrEpochMs(run.startedAt),
          finishedAt: wireDateOrEpochMs(run.finishedAt),
          createdAt: wireDateOrEpochMs(run.createdAt),
        }
        : run,
      workProductRunIds: wireSetOrRaw(input.workProductRunIds),
      transitionRunIds: wireSetOrRaw(input.transitionRunIds),
      agentCommentTimestamps: Array.isArray(agentCommentTimestamps)
        ? agentCommentTimestamps.map(wireDateOrEpochMs)
        : agentCommentTimestamps,
    },
    (r) => (typeof r === "boolean" ? r : null),
  );
}
