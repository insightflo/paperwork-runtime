// server/src/services/heartbeat-run-context.ts
//
// [파일 목적] heartbeat.ts 에서 기계적 추출된 순수 컨텍스트 헬퍼군의 Rust SSOT 어댑터.
//   런 contextSnapshot/payload 파생값 해석(빈 문자열 판정, taskKey 우선순위, 폴백 시도 회차,
//   에이전트 이름 정규화)만 담는다. 변환이 필요한 입력의 구현은 crates/heartbeat-core 에만 존재하며,
//   출력이 입력과 동일하거나 항상 null/0 인 trivial case 만 스폰 없이 조기 반환한다.
//
// [불변식]
//   - readNonEmptyString 은 trim 결과만 반환(빈 문자열·비문자열 → null).
//   - deriveTaskKey 의 우선순위(context taskKey→taskId→issueId, payload 동일 순서)는 디스패치
//     세대 앵커(heartbeat-retry-enqueue.ts 의 enqueue 함수들)와 계약을 공유한다 — 변경 금지.
//   - resolveAdapterFallbackAttempt 는 0 미만/비유한 값을 0 으로, normalizeAgentNameKey 는
//     trim+소문자 정규화 결과만 반환한다.
//   - Rust 스폰/계약 오류는 폴백 없이 호출자에게 그대로 전파된다.
import type { heartbeatRuns } from "@paperclipai/db";
import { runContextViaRust } from "./heartbeat-core-client-s2a.js";

export function readNonEmptyString(value: unknown): string | null {
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (trimmed === value) return value;
  }
  return runContextViaRust({ value }).readNonEmptyString;
}

export function deriveTaskKey(
  contextSnapshot: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown> | null | undefined,
) {
  return runContextViaRust({ contextSnapshot, payload }).taskKey;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && typeof (value as { toJSON?: unknown }).toJSON !== "function";
}

export function resolveAdapterFallbackAttempt(contextRaw: unknown) {
  if (contextRaw === null || contextRaw === undefined
    || typeof contextRaw === "string" || typeof contextRaw === "number" || typeof contextRaw === "boolean") {
    return 0;
  }
  if (Array.isArray(contextRaw) && typeof (contextRaw as { toJSON?: unknown }).toJSON !== "function") {
    return 0;
  }
  if (!isPlainJsonObject(contextRaw)) {
    return runContextViaRust({ contextRaw }).fallbackAttempt;
  }
  const descriptor = Object.getOwnPropertyDescriptor(contextRaw, "fallbackAttempt");
  if (descriptor === undefined || descriptor.enumerable !== true) return 0;
  if (!("value" in descriptor)) {
    return runContextViaRust({ contextRaw }).fallbackAttempt;
  }
  const fallbackAttempt = descriptor.value;
  if (typeof fallbackAttempt !== "number" || !Number.isFinite(fallbackAttempt) || fallbackAttempt <= 0) {
    return 0;
  }
  if (Number.isInteger(fallbackAttempt)) return fallbackAttempt;
  return runContextViaRust({ contextRaw }).fallbackAttempt;
}

export function normalizeAgentNameKey(value: string | null | undefined) {
  return runContextViaRust({ agentName: value }).agentNameKey;
}

export function runTaskKey(run: typeof heartbeatRuns.$inferSelect) {
  return deriveTaskKey(run.contextSnapshot as Record<string, unknown> | null, null);
}

export function isSameTaskScope(left: string | null, right: string | null) {
  return runContextViaRust({ left, right }).sameTaskScope;
}
