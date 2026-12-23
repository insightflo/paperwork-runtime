// [provider-unavailable] 계정 수준 provider 장애(쿼터 소진·자격·인증)의 단일 판정 테이블.
// - 어댑터가 이미 낸 typed 코드와, 실패 run 의 errorMessage/stderr 텍스트에서 나오는
//   quota 신호(명시 reset 이 15분 이상 남은 경우만)를 여기서 한 번만 타입값으로 바꾼다.
//   하위 결정(재시도·폴백·클레임 전환)은 이 테이블의 reason 값만 읽는다.
// - "unavailable" 홀드의 단일 진실원은 usage-limit gate다. 이 모듈은 게이트 기록 키
//   (adapterType, entry.provider ?? config.provider, entry.model ?? config.model — 결과 모델
//   절대 아님)를 만드는 하나의 헬퍼와, 명시 reset 일 때만 pacing circuit 를 거는 기록
//   헬퍼만 제공한다(바운드 홀드마다 outage 카드가 붙지 않게).
// - claude_auth_required 는 detector 가 stdout 전문을 스캔하기 때문에 제외한다
//   (detector 가 stderr/structured 만 보게 고칠 때까지 follow-up).
// - codex_auth_401_* 계열은 기존 codex 자동 차단(에이전트 pause) 규칙이 이미 권한을
//   가지므로 이 테이블에 넣지 않는다.

import { parseProviderRateLimitResetAtMs } from "./heartbeat-overload-backoff.js";
import type { UsageLimitGate, UsageLimitKey } from "./usage-limit-gate.js";

export type ProviderUnavailableReason = "quota_exhausted" | "entitlement" | "auth";

export const PROVIDER_UNAVAILABLE_REASON_BY_ERROR_CODE: Readonly<Record<string, ProviderUnavailableReason>> = Object.freeze({
  provider_quota_exhausted: "quota_exhausted",
  provider_entitlement_required: "entitlement",
  provider_auth_required: "auth",
  codex_auth_required: "auth",
  auth_failed: "auth",
  unauthorized: "auth",
});

/** quota 신호 + 명시 reset 조합에서만 quota_exhausted 로 분류한다. reset 이 15분 이하면 오늘의 백오프 유지. */
export const PROVIDER_UNAVAILABLE_RESET_MIN_GAP_MS = 15 * 60_000;

const QUOTA_SIGNAL_RE = /weekly\/monthly limit exhausted|(?:weekly|monthly) limit (?:is )?exhausted|limit will reset|quota (?:exceeded|exhausted)|usage limit reached/i;

function normalizePart(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function providerUnavailableReasonForErrorCode(errorCode: string | null | undefined): ProviderUnavailableReason | null {
  if (typeof errorCode !== "string") return null;
  return PROVIDER_UNAVAILABLE_REASON_BY_ERROR_CODE[errorCode] ?? null;
}

/** quota 신호 + "reset(s) at <future>" 이고 reset 이 15분 초과 남았을 때만 { resetsAtMs } 를 반환한다. */
export function classifyProviderQuotaExhausted(input: { errorText: string; nowMs?: number }): { resetsAtMs: number } | null {
  if (typeof input.errorText !== "string" || !QUOTA_SIGNAL_RE.test(input.errorText)) return null;
  const nowMs = input.nowMs ?? Date.now();
  const resetsAtMs = parseProviderRateLimitResetAtMs(input.errorText, nowMs);
  if (resetsAtMs === null || resetsAtMs - nowMs <= PROVIDER_UNAVAILABLE_RESET_MIN_GAP_MS) return null;
  return { resetsAtMs };
}

/**
 * 실패 결과에서 unavailable 사유를 판정한다.
 *   - typed 코드가 테이블에 있으면 그 reason 을 쓴다(quota 면 reset 도 파싱해 덧붙인다).
 *   - typed 코드가 없으면 errorMessage/stderr 텍스트의 quota 분류만 따른다(짧은 429 는 분류 없음).
 */
export function resolveProviderUnavailableFromFailure(input: {
  errorCode: string | null | undefined;
  errorMessage?: string | null;
  stderr?: string | null;
  nowMs?: number;
}): { reason: ProviderUnavailableReason; resetsAtMs: number | null } | null {
  const nowMs = input.nowMs ?? Date.now();
  const errorText = [input.errorMessage, input.stderr]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("\n");
  const typed = providerUnavailableReasonForErrorCode(input.errorCode);
  if (typed !== null) {
    const quota = typed === "quota_exhausted" && errorText.length > 0
      ? classifyProviderQuotaExhausted({ errorText, nowMs })
      : null;
    return { reason: typed, resetsAtMs: quota?.resetsAtMs ?? null };
  }
  const quota = errorText.length > 0 ? classifyProviderQuotaExhausted({ errorText, nowMs }) : null;
  return quota !== null ? { reason: "quota_exhausted", resetsAtMs: quota.resetsAtMs } : null;
}

/**
 * unavailable 홀드의 기록/조회 키를 하나의 규칙으로 만든다:
 * (adapterType, entry.provider ?? config.provider, entry.model ?? config.model).
 * entry 는 활성 폴백 오버레이(또는 폴백 후보), config 는 런타임/에이전트 설정이며
 * 결과 모델(adapterResult.model) 은 절대 키로 쓰지 않는다.
 */
export function buildProviderUnavailableTargetKey(input: {
  adapterType: string;
  entry?: { provider?: string | null; model?: string | null } | null;
  config?: { provider?: string | null; model?: string | null } | null;
}): UsageLimitKey {
  return {
    adapterType: input.adapterType,
    provider: normalizePart(input.entry?.provider) ?? normalizePart(input.config?.provider) ?? null,
    model: normalizePart(input.entry?.model) ?? normalizePart(input.config?.model) ?? null,
  };
}

/** circuit 를 거는 데 필요한 최소 표면(테스트 주입 가능). */
export type ProviderUnavailableCircuitTripper = {
  tripQuotaCircuitUntil(key: UsageLimitKey, resetAtMs: number, reason?: string | null): void;
};

/**
 * unavailable 홀드를 게이트에 기록하고, 명시 reset 이 있을 때만 같은 키로 circuit 를 건다.
 * 게이트 기록은 probe lease 를 정리하고(프로브가 결론 났다), circuit 는 바운드 홀드에는
 * 절대 걸지 않는다 — 바운드 홀드마다 provider outage 카드가 새로 붙지 않게.
 */
export function recordProviderUnavailableHold(input: {
  gate: UsageLimitGate;
  pacingTracker: ProviderUnavailableCircuitTripper;
  key: UsageLimitKey;
  reason: ProviderUnavailableReason;
  resetsAtMs?: number | null;
  nowMs?: number;
}): void {
  input.gate.recordProviderUnavailable(input.key, {
    reason: input.reason,
    resetsAtMs: input.resetsAtMs ?? null,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  const resetsAtMs = input.resetsAtMs ?? null;
  if (typeof resetsAtMs === "number" && Number.isFinite(resetsAtMs) && resetsAtMs > 0) {
    input.pacingTracker.tripQuotaCircuitUntil(input.key, resetsAtMs, `provider_unavailable:${input.reason}`);
  }
}
