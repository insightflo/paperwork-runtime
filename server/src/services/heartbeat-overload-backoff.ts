// server/src/services/heartbeat-overload-backoff.ts
//
// [purpose] LLM provider 429/일시 과부하(overload) 실패의 durable 백오프 재시도 결정 헬퍼.
//   [사용자 원칙 s34-w1] provider HTTP 429 / "Rate limit reached for requests" (예: glm-zcode)는
//   실제 계정 한도 소진이 아니라 일시적 서버 과부하다. 인증·설정·모델·명시적 쿼터 소진은
//   장기 백오프에 넣지 않고 기존 운영자 경로를 보존한다.
//   [호출부] heartbeat.ts 의 두 실패 후처리 지점(adapter run 실패 정산 직후)에서 사용.
//   순수 판정 함수는 heartbeat-stability.ts 의 노브 함수들과 같은 스타일을 따른다.

import { isNonRetryableTypedFailureErrorCode } from "./heartbeat-retry-context.js";
import { applyOverloadCooldownJitter } from "./heartbeat-overload-backoff-jitter.js";

/** 초기 실패 이후 자동으로 실행하는 provider-transient 재시도 최대 횟수. */
export const PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS = 6;

const PROVIDER_BACKOFF_DELAYS_SEC = [120, 300, 600, 1200, 1200, 1200] as const;
const PROVIDER_BACKOFF_CONTRACT_KIND = "provider_transient_retry" as const;
const PROVIDER_BACKOFF_SCHEMA_VERSION = 1 as const;
const SCAN_TEXT_MAX = 4_000;

export type ProviderBackoffErrorClass = "rate_limit" | "overloaded";
export type ProviderBackoffContract = {
  schemaVersion: typeof PROVIDER_BACKOFF_SCHEMA_VERSION;
  kind: typeof PROVIDER_BACKOFF_CONTRACT_KIND;
  notBefore: string;
  attempt: number;
  maxAttempts: typeof PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS;
  errorClass: ProviderBackoffErrorClass;
  parentRunId: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasStandaloneStatusCode(text: string, statusCode: string): boolean {
  return new RegExp(`(?<![0-9a-z])${statusCode}(?![0-9a-z])`).test(text);
}

const hasAnyPhrase = (text: string, phrases: readonly string[]): boolean =>
  phrases.some((phrase) => text.includes(phrase));

const PERMANENT_PROVIDER_STATUS_CODES = ["400", "401", "403", "404", "409", "422"] as const;
const PERMANENT_PROVIDER_PHRASES = [
  "invalid api key", "invalid grant", "unauthenticated", "unauthorized",
  "authentication error", "authentication failed", "authentication required",
  "authorization error", "authorization required", "access denied", "permission denied",
  "token expired", "session expired", "forbidden", "permission",
  "model not found", "invalid model", "unknown model",
  "invalid config", "missing config", "configuration error",
  "insufficient quota", "quota exceeded", "billing limit", "credits exhausted",
] as const;
const RATE_LIMIT_PHRASES = [
  "rate limit", "rate-limit", "rate_limit", "too many requests",
  "provider throttle", "provider_throttle", "throttled",
] as const;
const OVERLOAD_PHRASES = [
  "overloaded", "service unavailable", "temporarily unavailable", "provider busy", "server busy",
] as const;

/** 영구 인증/설정/모델/쿼터 실패 신호 — transient congestion 판정보다 항상 먼저 거부한다. */
export function isPermanentProviderFailureError(text: string | null | undefined): boolean {
  if (typeof text !== "string") return false;
  const normalized = text.slice(0, SCAN_TEXT_MAX).toLowerCase();
  if (normalized.length === 0) return false;
  const tokenized = normalized.replace(/[_-]+/g, " ");
  return PERMANENT_PROVIDER_STATUS_CODES.some((code) => hasStandaloneStatusCode(normalized, code) || hasStandaloneStatusCode(tokenized, code))
    || /(^|[^a-z])(?:auth|authentication|authorization|unauthenticated|unauthorized)(?![a-z])/.test(normalized)
    || hasAnyPhrase(tokenized, PERMANENT_PROVIDER_PHRASES);
}

/** provider transient congestion 판정. 인증·설정·모델·쿼터 실패는 denylist 가 먼저 제외한다. */
export function classifyTransientProviderError(text: string | null | undefined): ProviderBackoffErrorClass | null {
  if (typeof text !== "string") return null;
  const normalized = text.slice(0, SCAN_TEXT_MAX).toLowerCase();
  if (normalized.length === 0 || isPermanentProviderFailureError(normalized)) return null;
  if (hasStandaloneStatusCode(normalized, "429") || hasAnyPhrase(normalized, RATE_LIMIT_PHRASES)) return "rate_limit";
  if (hasStandaloneStatusCode(normalized, "503") || hasStandaloneStatusCode(normalized, "529")
    || hasAnyPhrase(normalized, OVERLOAD_PHRASES) || /\bbusy\b/.test(normalized)) return "overloaded";
  return null;
}

/** provider 429/일시 과부하 신호(텍스트) 판정 — null/빈값/무관한 실패는 false. */
export function isTransientServerOverloadError(text: string | null | undefined): boolean {
  return classifyTransientProviderError(text) !== null;
}

/** Typed transient provider failure codes emitted by thin adapters. */
export function classifyTypedTransientProviderError(
  errorCode: string | null | undefined,
): ProviderBackoffErrorClass | null {
  if (errorCode === "provider_rate_limited") return "rate_limit";
  if (errorCode === "provider_overloaded") return "overloaded";
  return null;
}

const PROVIDER_RESET_AT_RE = /\bresets?\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?: ?\(?(Z|(?:UTC|GMT)(?: ?[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2})\b)?)?/i;

/**
 * 명시적 provider quota reset 시각(외부 provider 기계 오류 계약)을 UTC ms로 읽는다.
 * 시각만 있고 zone 이 없으면 UTC+08:00 로 읽는다 — zone 없이 시각을 보내는 알려진 유일한 provider는
 * z.ai(glm 429: "Your limit will reset at 2026-12-24 17:10:38")이고 그 시각은 베이징 시간(UTC+8)이다.
 * 명시적 zone(Z/UTC/GMT/offset, 앞에 공백이나 괄호가 있어도)은 그 zone 그대로, 시각 없는 날짜는 기존처럼 그날 UTC 자정으로 읽는다.
 */
export function parseProviderRateLimitResetAtMs(errorText: string | null | undefined, nowMs = Date.now()): number | null {
  if (typeof errorText !== "string") return null;
  const match = PROVIDER_RESET_AT_RE.exec(errorText.slice(0, SCAN_TEXT_MAX));
  if (!match) return null;
  const [year, month, day] = match[1]!.split("-").map(Number);
  const [hour, minute, second] = [Number(match[2] ?? 0), Number(match[3] ?? 0), Number(match[4] ?? 0)];
  const utcBaseMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const utcBase = new Date(utcBaseMs);
  if (utcBase.getUTCFullYear() !== year || utcBase.getUTCMonth() !== month - 1 || utcBase.getUTCDate() !== day || utcBase.getUTCHours() !== hour || utcBase.getUTCMinutes() !== minute || utcBase.getUTCSeconds() !== second) return null;
  const zone = match[5] ?? (match[2] !== undefined ? "+08:00" : "Z");
  // Z·UTC·GMT 단독은 offset 0, "UTC+08:00"·"GMT-5"처럼 뒤에 붙은 offset 은 반드시 적용한다.
  const offset = /([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(zone);
  const zoneMinutes = offset ? (Number(offset[2]) * 60 + Number(offset[3] ?? 0)) * (offset[1] === "+" ? 1 : -1) : 0;
  const resetAtMs = utcBaseMs - zoneMinutes * 60_000;
  return resetAtMs > nowMs ? resetAtMs : null;
}

function resolveRetryAfterMs(
  retryAfterMs?: number | null, errorMeta?: Record<string, unknown> | null, errorText?: string | null, nowMs = Date.now(),
): number | null {
  const metaMs = errorMeta?.retryAfterMs;
  const metaSec = errorMeta?.retryAfterSec;
  const explicit = typeof retryAfterMs === "number" ? retryAfterMs
    : typeof metaMs === "number" ? metaMs
      : typeof metaSec === "number" ? metaSec * 1000 : null;
  const resetAtMs = parseProviderRateLimitResetAtMs(errorText, nowMs);
  const candidate = explicit ?? (resetAtMs !== null ? resetAtMs - nowMs : null);
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? candidate : null;
}

/** 시도 1..6 의 고정 백오프(초): 2m,5m,10m,20m,20m,20m (retryAfterMs·옵트인 지터 반영). */
export function computeOverloadCooldownSec(
  attempt: number,
  options?: { retryAfterMs?: number | null; jitterPct?: number | null; random?: () => number },
): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const scheduleSec = PROVIDER_BACKOFF_DELAYS_SEC[Math.min(safeAttempt, PROVIDER_BACKOFF_DELAYS_SEC.length) - 1] ?? 120;
  return applyOverloadCooldownJitter(scheduleSec, typeof options === "object" && options !== null ? options : undefined);
}

/** [인간 카드 가드] 과부하 재시도가 남았을 때만 인간 승격을 미루고, 소진 후에는 허용한다. */
export function shouldEscalateToHumanOnFailure(input: {
  isOverload: boolean;
  retriesExhausted?: boolean;
}): boolean {
  return !input.isOverload || input.retriesExhausted === true;
}

export type OverloadFailureHandling = {
  readonly isOverload: boolean;
  /** true 면 호출부가 durable child run 을 즉시 큐잉해야 한다. */
  readonly retryQueued: boolean;
  readonly cooldownSec: number;
  /** 다음 재시도 회차(1 기반). processLossRetryCount + 1. */
  readonly attempt: number;
  readonly errorClass: ProviderBackoffErrorClass | null;
  readonly escalateToHuman: boolean;
};

/**
 * 단일 실패의 과부하 후처리 결정 — heartbeat.ts 두 실패 지점이 공유하는 계약.
 *   - 과부하 아님 → 기존 동작 보존(재시도 없음).
 *   - 과부하 + 예산 내 → durable 백오프 재시도, 인간 카드 없음.
 *   - 과부하 + 6회 소진 → 추가 재시도 없이 일반 정산/카드 경로 허용.
 */
export function resolveOverloadFailureHandling(input: {
  errorText: string | null | undefined;
  errorCode?: string | null;
  processLossRetryCount?: number | null;
  retryAfterMs?: number | null;
  errorMeta?: Record<string, unknown> | null;
}): OverloadFailureHandling {
  // [typed-code supremacy] fuse/strict-continuation typed failures 는 텍스트가 과부하 신호와
  //   일치해도 절대 overload 재실행으로 분류하지 않는다 — 자동 복구는 typed code 로만 결정한다.
  const classificationText = input.errorCode ? `${input.errorCode}\n${input.errorText ?? ""}` : input.errorText;
  const errorClass = input.errorCode != null && isNonRetryableTypedFailureErrorCode(input.errorCode)
    ? null
    : classifyTypedTransientProviderError(input.errorCode) ?? classifyTransientProviderError(classificationText);
  if (!errorClass) {
    return { isOverload: false, retryQueued: false, cooldownSec: 0, attempt: 0, errorClass: null, escalateToHuman: true };
  }
  const attempt = Math.max(0, Math.floor(input.processLossRetryCount ?? 0)) + 1;
  if (attempt > PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS) {
    return { isOverload: true, retryQueued: false, cooldownSec: 0, attempt, errorClass, escalateToHuman: true };
  }
  const retryAfterMs = resolveRetryAfterMs(input.retryAfterMs, input.errorMeta, input.errorText);
  return {
    isOverload: true, retryQueued: true, cooldownSec: computeOverloadCooldownSec(attempt, { retryAfterMs }),
    attempt, errorClass, escalateToHuman: false,
  };
}

/** heartbeat 런 이벤트용 과부하 백오프 메시지(표시용 — 실행 근거 아님). */
export function overloadBackoffEventMessage(overloadFailure: OverloadFailureHandling): string {
  return overloadFailure.retryQueued
    ? `Run failed (transient server overload) — durable retry ${overloadFailure.attempt}/${PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS} scheduled in ${overloadFailure.cooldownSec}s`
    : "Run failed (transient server overload) — bounded retry budget exhausted; ordinary settlement may proceed";
}

/** machine-written provider backoff 계약 생성. 실행 시각 계산의 유일한 원천이다. */
export function buildProviderBackoffContract(input: {
  parentRunId: string;
  attempt: number;
  errorClass: ProviderBackoffErrorClass;
  now: Date;
  retryAfterMs?: number | null;
  cooldownSec?: number | null;
}): ProviderBackoffContract {
  if (!input.parentRunId) throw new Error("provider_backoff_parent_run_required");
  if (!Number.isInteger(input.attempt) || input.attempt < 1 || input.attempt > PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS) {
    throw new Error("provider_backoff_attempt_out_of_range");
  }
  const cooldownSec =
    typeof input.cooldownSec === "number" && Number.isFinite(input.cooldownSec) && input.cooldownSec > 0
      ? Math.floor(input.cooldownSec)
      : computeOverloadCooldownSec(input.attempt, { retryAfterMs: input.retryAfterMs });
  return {
    schemaVersion: PROVIDER_BACKOFF_SCHEMA_VERSION,
    kind: PROVIDER_BACKOFF_CONTRACT_KIND,
    notBefore: new Date(input.now.getTime() + cooldownSec * 1000).toISOString(),
    attempt: input.attempt,
    maxAttempts: PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS,
    errorClass: input.errorClass,
    parentRunId: input.parentRunId,
  };
}

export type ProviderBackoffReadResult =
  | { kind: "none" }
  | { kind: "valid"; contract: ProviderBackoffContract }
  | { kind: "invalid" };

const PROVIDER_BACKOFF_CONTRACT_KEYS = new Set([
  "schemaVersion", "kind", "notBefore", "attempt", "maxAttempts", "errorClass", "parentRunId",
]);
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseStrictUtcIsoMs(value: string): number | null {
  const match = UTC_ISO_RE.exec(value);
  if (!match) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const parsed = new Date(ms);
  return parsed.getUTCFullYear() === Number(match[1])
    && parsed.getUTCMonth() + 1 === Number(match[2])
    && parsed.getUTCDate() === Number(match[3])
    && parsed.getUTCHours() === Number(match[4])
    && parsed.getUTCMinutes() === Number(match[5])
    && parsed.getUTCSeconds() === Number(match[6])
    ? ms
    : null;
}

/** contextSnapshot.providerBackoff strict validator — malformed JSON 은 실행 근거가 아니다. */
export function readProviderBackoffContract(
  contextSnapshot: unknown,
  expectedParentRunId?: string | null,
): ProviderBackoffReadResult {
  if (!isRecord(contextSnapshot) || !("providerBackoff" in contextSnapshot)) return { kind: "none" };
  const value = contextSnapshot.providerBackoff;
  if (!isRecord(value)) return { kind: "invalid" };
  if (Object.keys(value).some((key) => !PROVIDER_BACKOFF_CONTRACT_KEYS.has(key))) return { kind: "invalid" };
  const notBefore = value.notBefore;
  const notBeforeMs = typeof notBefore === "string" ? parseStrictUtcIsoMs(notBefore) : null;
  const contract = {
    schemaVersion: value.schemaVersion,
    kind: value.kind,
    notBefore,
    attempt: value.attempt,
    maxAttempts: value.maxAttempts,
    errorClass: value.errorClass,
    parentRunId: value.parentRunId,
  };
  if (contract.schemaVersion !== PROVIDER_BACKOFF_SCHEMA_VERSION
    || contract.kind !== PROVIDER_BACKOFF_CONTRACT_KIND
    || typeof contract.notBefore !== "string" || notBeforeMs === null
    || !Number.isInteger(contract.attempt)
    || (contract.attempt as number) < 1
    || (contract.attempt as number) > PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS
    || contract.maxAttempts !== PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS
    || (contract.errorClass !== "rate_limit" && contract.errorClass !== "overloaded")
    || typeof contract.parentRunId !== "string" || !UUID_RE.test(contract.parentRunId)
    || (expectedParentRunId !== undefined && contract.parentRunId !== expectedParentRunId)) {
    return { kind: "invalid" };
  }
  return { kind: "valid", contract: contract as ProviderBackoffContract };
}

export type ProviderBackoffClaimGate = "absent" | "wait" | "due" | "invalid";

/** 실행 게이트 — 미래 notBefore 는 대기, 손상 계약은 fail-closed 비클레임이다. */
export function providerBackoffClaimGate(
  contextSnapshot: unknown,
  now: Date,
  expectedParentRunId?: string | null,
): ProviderBackoffClaimGate {
  const read = readProviderBackoffContract(contextSnapshot, expectedParentRunId);
  if (read.kind === "none") return "absent";
  if (read.kind === "invalid") return "invalid";
  return Date.parse(read.contract.notBefore) > now.getTime() ? "wait" : "due";
}
