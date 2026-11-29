// server/src/services/heartbeat-core-client-s2b.ts
//
// [목적] crates/heartbeat-core Stage 2B 서브커맨드의 동기(sync) Rust SSOT Node 브리지.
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
