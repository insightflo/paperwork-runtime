// [provider-reset-timezone S1-23] zone-less provider reset 시각 해석 계약.
// - 라이브 사고(z.ai glm, 2026-12-24): 08:32 UTC(17:32 KST)에 429 거절,
//   본문은 "Your limit will reset at 2026-12-24 17:10:38" — 시각만 있고 zone 이 없다.
//   이 값은 UTC+08:00 로 읽어야 09:10:38 UTC(38분 뒤)가 되고 5시간 창과 맞는다.
// - 명시적 zone(Z/UTC/offset)은 그 zone 그대로, 시각 없는 날짜는 기존값(그날 UTC 자정)을 유지한다.
// - 지난 값은 null(fail-closed) — 회로/홀드/카드는 파싱된 값만 소비한다.
import { describe, expect, it } from "vitest";
import { parseProviderRateLimitResetAtMs } from "../services/heartbeat-overload-backoff.js";

const LIVE_REFUSED_AT_MS = Date.UTC(2026, 11, 24, 8, 32, 0); // 라이브 거절 시각 17:32 KST
const LIVE_RESET_TEXT = "429: Usage limit reached for 5 hour. Your limit will reset at 2026-12-24 17:10:38";
const LIVE_RESET_AT_UTC_MS = Date.UTC(2026, 11, 24, 9, 10, 38); // UTC+8 해석 → 38분 뒤 리셋

describe("parseProviderRateLimitResetAtMs zone handling", () => {
  it("(a) reads the live zone-less z.ai reset text at 08:32 UTC as 09:10:38 UTC", () => {
    expect(parseProviderRateLimitResetAtMs(LIVE_RESET_TEXT, LIVE_REFUSED_AT_MS)).toBe(LIVE_RESET_AT_UTC_MS);
  });

  it("(b) honors explicit Z, UTC, +08:00 and -05:00 suffixes as the stated instant", () => {
    const statedUtcMs = Date.UTC(2026, 11, 24, 17, 10, 38);
    expect(parseProviderRateLimitResetAtMs(`${LIVE_RESET_TEXT}Z`, LIVE_REFUSED_AT_MS)).toBe(statedUtcMs);
    expect(parseProviderRateLimitResetAtMs(`${LIVE_RESET_TEXT}UTC`, LIVE_REFUSED_AT_MS)).toBe(statedUtcMs);
    expect(parseProviderRateLimitResetAtMs(`${LIVE_RESET_TEXT}+08:00`, LIVE_REFUSED_AT_MS)).toBe(LIVE_RESET_AT_UTC_MS);
    expect(parseProviderRateLimitResetAtMs(`${LIVE_RESET_TEXT}-05:00`, LIVE_REFUSED_AT_MS)).toBe(Date.UTC(2026, 11, 24, 22, 10, 38));
  });

  it("(c) reads a zone-less weekly reset in UTC+8 and keeps a date-only value at UTC midnight as before", () => {
    const weeklyText = "429: Weekly Limit Exhausted. Your limit will reset at 2026-12-28 17:10:38";
    expect(parseProviderRateLimitResetAtMs(weeklyText, LIVE_REFUSED_AT_MS)).toBe(Date.UTC(2026, 11, 28, 9, 10, 38));
    expect(parseProviderRateLimitResetAtMs("Your limit will reset on 2026-12-28", LIVE_REFUSED_AT_MS)).toBe(Date.UTC(2026, 11, 28, 0, 0, 0));
    expect(parseProviderRateLimitResetAtMs("Your limit will reset on 2026-12-20", LIVE_REFUSED_AT_MS)).toBeNull();
  });

  it("(d) returns null for a zone-less value that has passed in UTC+8 even when it would lie ahead read as UTC", () => {
    // 17:10:38 zone-less → 09:10:38 UTC. 10:00 UTC 시점에는 지났으므로 null 이다
    // (UTC 로 읽으면 17:10:38 로 아직 미래지만 그 해석은 폐기한다).
    expect(parseProviderRateLimitResetAtMs(LIVE_RESET_TEXT, Date.UTC(2026, 11, 24, 10, 0, 0))).toBeNull();
  });

  it("(b) reads a zone that is separated from the time by a space or written in brackets", () => {
    const now = Date.UTC(2026, 11, 24, 8, 32);
    const at = (zone: string) =>
      parseProviderRateLimitResetAtMs(`Usage limit reached. Your limit will reset at 2026-12-24 17:10:38${zone}`, now);
    for (const zone of [" UTC", " GMT", " (UTC)", " Z", " +00:00", " UTC."]) {
      expect(at(zone), zone).toBe(Date.UTC(2026, 11, 24, 17, 10, 38));
    }
    expect(at(" -0500")).toBe(Date.UTC(2026, 11, 24, 22, 10, 38));
    // A following word is not a zone.
    expect(at(" Zhipu account")).toBe(Date.UTC(2026, 11, 24, 9, 10, 38));
  });

  it("(b) applies an offset that is written after UTC or GMT", () => {
    const now = Date.UTC(2026, 11, 24, 8, 32);
    const at = (zone: string) =>
      parseProviderRateLimitResetAtMs(`Usage limit reached. Your limit will reset at 2026-12-24 17:10:38${zone}`, now);
    for (const zone of ["UTC+08:00", " UTC+08:00", " GMT+08:00", " (UTC+08:00)", " (GMT+0800)", " UTC+8", " UTC +08:00", " UTC+08:00."]) {
      expect(at(zone), zone).toBe(Date.UTC(2026, 11, 24, 9, 10, 38));
    }
    expect(at(" UTC-05:00")).toBe(Date.UTC(2026, 11, 24, 22, 10, 38));
    expect(at(" GMT-5")).toBe(Date.UTC(2026, 11, 24, 22, 10, 38));
    expect(at(" UTC+05:30")).toBe(Date.UTC(2026, 11, 24, 11, 40, 38));
  });
});
