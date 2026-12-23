// [PROVIDER-OUTAGE-FAILOVER S1a] unavailable 홀드와 probe lease 의 게이트 계약을 검증한다.
// - usage-limit gate 하나가 "unavailable" 의 단일 진실원이다(레지스트리 추가 금지).
// - 명시 reset 이 있을 때만 pacing circuit 를 건다(바운드 홀드마다 아웃티지 카드가 붙지 않게).
// - 홀드는 절대 짧아지지 않고, 만료 후 claimProviderProbe 는 정확히 한 run 만 재입장시킨다.
import { describe, expect, it } from "vitest";
import { createProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import {
  DEFAULT_PROVIDER_FAILURE_HOLD_MS,
  DEFAULT_QUOTA_FALLBACK_HOLD_MS,
  DEFAULT_QUOTA_RESET_GRACE_MS,
  createUsageLimitGate,
  type UsageLimitKey,
} from "../services/usage-limit-gate.js";
import { recordProviderUnavailableHold } from "../services/provider-unavailable.js";

const NOW_MS = 1_000_000;
const KEY: UsageLimitKey = { adapterType: "devin_local", provider: "devin", model: "swe-2-flash-medium" };

describe("usage limit gate unavailable hold", () => {
  it("holds until resetsAtMs + grace when the reset is known and for the bounded default otherwise", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "quota_exhausted", resetsAtMs: NOW_MS + 3_600_000, nowMs: NOW_MS });
    expect(gate.isProviderUnavailable(KEY, NOW_MS)).toEqual({
      unavailable: true,
      reason: "quota_exhausted",
      resetsAtMs: NOW_MS + 3_600_000 + DEFAULT_QUOTA_RESET_GRACE_MS,
    });
    expect(gate.isBlocked(KEY, NOW_MS).blocked).toBe(true);
    expect(gate.isProviderUnavailable(KEY, NOW_MS + 3_600_000 + DEFAULT_QUOTA_RESET_GRACE_MS - 1).unavailable).toBe(true);
    expect(gate.isProviderUnavailable(KEY, NOW_MS + 3_600_000 + DEFAULT_QUOTA_RESET_GRACE_MS).unavailable).toBe(false);
    expect(gate.isBlocked(KEY, NOW_MS + 3_600_000 + DEFAULT_QUOTA_RESET_GRACE_MS).blocked).toBe(false);

    gate.clear();
    gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
    expect(gate.isProviderUnavailable(KEY, NOW_MS)).toMatchObject({
      unavailable: true,
      reason: "entitlement",
      resetsAtMs: NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS,
    });
  });

  it("never shortens a later unavailable hold and an expired tombstone stops blocking", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "quota_exhausted", resetsAtMs: NOW_MS + 3_600_000, nowMs: NOW_MS });
    gate.recordProviderUnavailable(KEY, { reason: "auth", nowMs: NOW_MS + 1_000 });
    expect(gate.isProviderUnavailable(KEY, NOW_MS + 1_000).resetsAtMs).toBe(NOW_MS + 3_600_000 + DEFAULT_QUOTA_RESET_GRACE_MS);

    gate.clear();
    gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
    const expiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
    expect(gate.isProviderUnavailable(KEY, expiredAt).unavailable).toBe(false);
    expect(gate.isBlocked(KEY, expiredAt).blocked).toBe(false);
    expect(gate.getSnapshot(expiredAt)).toEqual({ limitedModels: [], failedModels: [] });
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: expiredAt })).toBe("admitted");
  });

  it("recordSuccess clears the unavailable entry and its probe lease", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
    const expiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: expiredAt })).toBe("admitted");
    gate.recordSuccess(KEY);
    expect(gate.isProviderUnavailable(KEY, expiredAt).unavailable).toBe(false);
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: expiredAt })).toBe("open");
  });

  it("keeps the snapshot contract limited to limit/failed entries", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "quota_exhausted", resetsAtMs: NOW_MS + 3_600_000, nowMs: NOW_MS });
    expect(gate.getSnapshot(NOW_MS)).toEqual({ limitedModels: [], failedModels: [] });
    const otherKey = { ...KEY, model: "other-model" };
    gate.recordQuotaLimit(otherKey, { resetsAtMs: NOW_MS + 60_000, nowMs: NOW_MS, reason: "rate_limit" });
    expect(gate.getSnapshot(NOW_MS).limitedModels).toHaveLength(1);
    expect(gate.getSnapshot(NOW_MS).failedModels).toHaveLength(0);
  });
});

describe("unavailable hold vs concurrent ordinary records (rework r1)", () => {
  it("an ordinary provider failure from a concurrent run does not shorten or retype an active unavailable hold", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "quota_exhausted", resetsAtMs: NOW_MS + 48 * 3_600_000, nowMs: NOW_MS });
    gate.recordProviderFailure(KEY, { nowMs: NOW_MS + 1_000, reason: "adapter_failed" });
    expect(gate.isProviderUnavailable(KEY, NOW_MS + 2_000)).toEqual({
      unavailable: true,
      reason: "quota_exhausted",
      resetsAtMs: NOW_MS + 48 * 3_600_000 + DEFAULT_QUOTA_RESET_GRACE_MS,
    });
    expect(gate.isBlocked(KEY, NOW_MS + 2_000)).toMatchObject({ blocked: true, kind: "unavailable" });
    expect(gate.isProviderUnavailable(KEY, NOW_MS + 2_000 + DEFAULT_PROVIDER_FAILURE_HOLD_MS).unavailable).toBe(true);
  });

  it("a longer quota limit record does not retype or extend an active unavailable hold", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "quota_exhausted", resetsAtMs: NOW_MS + 3_600_000, nowMs: NOW_MS });
    gate.recordQuotaLimit(KEY, { resetsAtMs: NOW_MS + 48 * 3_600_000, nowMs: NOW_MS + 1_000, reason: "rate_limit" });
    expect(gate.isProviderUnavailable(KEY, NOW_MS + 2_000)).toEqual({
      unavailable: true,
      reason: "quota_exhausted",
      resetsAtMs: NOW_MS + 3_600_000 + DEFAULT_QUOTA_RESET_GRACE_MS,
    });
  });

  it("after expiry an ordinary record may apply while a live probe lease still gates other runs", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
    const expiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: expiredAt })).toBe("admitted");
    gate.recordProviderFailure(KEY, { nowMs: expiredAt + 1_000 });
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: expiredAt + 2_000 })).toBe("wait");
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: expiredAt + 2_000 })).toBe("admitted");
  });
});

describe("claimProviderProbe lease", () => {
  it("refuses to probe while the hold is active and admits exactly one run after expiry", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: NOW_MS })).toBe("blocked");

    const expiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: expiredAt })).toBe("admitted");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: expiredAt + 1 })).toBe("wait");
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: expiredAt + 2 })).toBe("admitted");

    gate.releaseProviderProbeForRun("run-a");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: expiredAt + 3 })).toBe("admitted");
  });

  it("returns open for a never-blocked key and admits without creating a lease", () => {
    const gate = createUsageLimitGate();
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: NOW_MS })).toBe("open");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: NOW_MS })).toBe("open");
  });

  it("an unreleased probe lease lapses after one bounded hold and the next run is admitted", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
    const expiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: expiredAt })).toBe("admitted");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: expiredAt + DEFAULT_QUOTA_FALLBACK_HOLD_MS - 1 })).toBe("wait");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: expiredAt + DEFAULT_QUOTA_FALLBACK_HOLD_MS })).toBe("admitted");
  });

  it("recording a fresh unavailable hold concludes the probe and re-blocks the target", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
    const expiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: expiredAt })).toBe("admitted");
    gate.recordProviderUnavailable(KEY, { reason: "quota_exhausted", resetsAtMs: NOW_MS + 3_600_000, nowMs: expiredAt + 1 });
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: expiredAt + 2 })).toBe("blocked");
  });
});

describe("recordProviderUnavailableHold circuit trip", () => {
  it("trips the pacing quota circuit with the same key only for an explicit reset", () => {
    const gate = createUsageLimitGate();
    const tracker = createProviderPacingTracker();
    recordProviderUnavailableHold({
      gate,
      pacingTracker: tracker,
      key: KEY,
      reason: "quota_exhausted",
      resetsAtMs: NOW_MS + 3_600_000,
      nowMs: NOW_MS,
    });
    const circuit = tracker.getQuotaCircuit(KEY, NOW_MS);
    expect(circuit).not.toBeNull();
    expect(circuit?.resetAtMs).toBe(NOW_MS + 3_600_000);
    expect(circuit?.reason).toContain("quota_exhausted");
    expect(tracker.canClaimRun({ agentId: "agent-1", configuredSlots: 1, key: KEY }, NOW_MS)).toBe(false);

    const gate2 = createUsageLimitGate();
    const tracker2 = createProviderPacingTracker();
    recordProviderUnavailableHold({
      gate: gate2,
      pacingTracker: tracker2,
      key: KEY,
      reason: "entitlement",
      resetsAtMs: null,
      nowMs: NOW_MS,
    });
    expect(tracker2.getQuotaCircuit(KEY, NOW_MS)).toBeNull();
    expect(tracker2.canClaimRun({ agentId: "agent-1", configuredSlots: 1, key: KEY }, NOW_MS)).toBe(true);
  });
});
