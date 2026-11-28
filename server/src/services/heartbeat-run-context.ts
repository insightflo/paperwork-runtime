// server/src/services/heartbeat-run-context.ts
//
// [파일 목적] heartbeat.ts 에서 기계적 추출된 순수 컨텍스트 헬퍼군의 Rust SSOT 어댑터.
//   런 contextSnapshot/payload 파생값 해석(빈 문자열 판정, taskKey 우선순위, 폴백 시도 회차,
//   에이전트 이름 정규화)만 담는다. 구현은 crates/heartbeat-core 에만 존재한다.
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
  return runContextViaRust({ value }).readNonEmptyString;
}

export function deriveTaskKey(
  contextSnapshot: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown> | null | undefined,
) {
  return runContextViaRust({ contextSnapshot, payload }).taskKey;
}

export function resolveAdapterFallbackAttempt(contextRaw: unknown) {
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
