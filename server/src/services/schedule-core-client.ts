// server/src/services/schedule-core-client.ts
//
// [목적] crates/schedule-core (paperwork-schedule-core) stdin/stdout JSON CLI 의 동기(sync)
//   Node 브리지. TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "./rust-binary-resolver.js";
import { createRustResultMemo, rustMemoKey, type RustResultMemo } from "./rust-result-memo.js";

const SCHEDULE_CORE_TIMEOUT_MS = 10_000;
const SCHEDULE_CORE_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const SCHEDULE_STATIC_RESULT_MEMO = createRustResultMemo({
  ttlMs: 120_000,
  maxEntries: 256,
  maxKeyChars: 4 * 1024,
});

/** cron.ts 의 ParsedCron 와 같은 구조 — 순환 import 없이 클라이언트가 구조적으로 소유한다. */
export interface ScheduleCoreParsedCron {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
}

function runScheduleCoreStrict<T>(
  subcommand: "parse" | "validate" | "next-run",
  payload: Record<string, unknown>,
  validateShape: (response: unknown) => T | null,
  memo?: RustResultMemo,
): T {
  const bin = resolveRustBinary("PAPERWORK_SCHEDULE_CORE_BIN", "schedule-core", "paperwork-schedule-core");
  const input = JSON.stringify(payload);
  const memoKey = memo === undefined ? null : rustMemoKey(bin, subcommand, input);
  if (memo !== undefined && memoKey !== null) {
    const cached = memo.get<T>(memoKey);
    if (cached !== undefined) return cached;
  }
  const result = spawnSync(bin, [subcommand], {
    input,
    encoding: "utf8",
    timeout: SCHEDULE_CORE_TIMEOUT_MS,
    maxBuffer: SCHEDULE_CORE_MAX_BUFFER_BYTES,
  });
  if (result.error) {
    throw new Error(`[schedule-core] spawn_error (${subcommand}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim().slice(-512);
    const exitReason = result.status === null && result.signal
      ? `signal_${result.signal}`
      : `exit_${result.status ?? "signal"}`;
    if (result.status === 1 && stderr !== "") {
      throw new Error(stderr);
    }
    throw new Error(`[schedule-core] ${exitReason} (${subcommand})${stderr ? `: ${stderr}` : ""}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    throw new Error(`[schedule-core] bad_json (${subcommand})`);
  }
  const shaped = validateShape(parsed);
  if (shaped === null) {
    throw new Error(`[schedule-core] bad_shape (${subcommand})`);
  }
  if (memo !== undefined && memoKey !== null) memo.set(memoKey, shaped);
  return shaped;
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value)
    && value.every((item) => typeof item === "number" && Number.isFinite(item));
}

/** parse — 성공 {ok:true,parsed:{minutes,hours,daysOfMonth,months,daysOfWeek}}, 도메인 오류 exit 1. */
export function parseCronViaRust(expression: string): ScheduleCoreParsedCron {
  return runScheduleCoreStrict("parse", { expression }, (r) => {
    if (typeof r !== "object" || r === null) return null;
    const record = r as Record<string, unknown>;
    if (record.ok !== true) return null;
    const parsed = record.parsed;
    if (typeof parsed !== "object" || parsed === null) return null;
    const p = parsed as Record<string, unknown>;
    if (!isNumberArray(p.minutes) || !isNumberArray(p.hours) || !isNumberArray(p.daysOfMonth)
      || !isNumberArray(p.months) || !isNumberArray(p.daysOfWeek)) {
      return null;
    }
    return {
      minutes: p.minutes,
      hours: p.hours,
      daysOfMonth: p.daysOfMonth,
      months: p.months,
      daysOfWeek: p.daysOfWeek,
    };
  }, SCHEDULE_STATIC_RESULT_MEMO);
}

/** validate — {valid:true,error:null} 또는 {valid:false,error:string}. */
export function validateCronViaRust(expression: string): { error: string | null } {
  return runScheduleCoreStrict("validate", { expression }, (r) => {
    if (typeof r !== "object" || r === null) return null;
    const { valid, error } = r as { valid?: unknown; error?: unknown };
    if (valid === true && error === null) return { error: null };
    if (valid === false && typeof error === "string") return { error };
    return null;
  }, SCHEDULE_STATIC_RESULT_MEMO);
}

/** next-run — 성공 {ok:true,nextMs:number|null}. nextMs:null=탐색 한도 내 매치 없음. */
export function nextRunViaRust(
  expression: string,
  afterMs: number,
): { nextMs: number | null } {
  return runScheduleCoreStrict("next-run", { expression, afterMs }, (r) => {
    if (typeof r !== "object" || r === null) return null;
    const record = r as Record<string, unknown>;
    if (record.ok !== true) return null;
    const nextMs = record.nextMs;
    if (nextMs === null) return { nextMs: null };
    if (typeof nextMs === "number" && Number.isFinite(nextMs)) return { nextMs };
    return null;
  });
}
