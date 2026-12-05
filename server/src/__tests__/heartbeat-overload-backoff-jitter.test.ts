import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeOverloadCooldownSec } from "../services/heartbeat-overload-backoff.js";
import {
  applyOverloadCooldownJitter,
  PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV,
  resolveProviderBackoffJitterPct,
} from "../services/heartbeat-overload-backoff-jitter.js";

describe("resolveProviderBackoffJitterPct", () => {
  it("defaults to 0, ignores invalid/non-positive values, and clamps to 30%", () => {
    expect(resolveProviderBackoffJitterPct(undefined)).toBe(0);
    expect(resolveProviderBackoffJitterPct("")).toBe(0);
    expect(resolveProviderBackoffJitterPct("abc")).toBe(0);
    expect(resolveProviderBackoffJitterPct("-10")).toBe(0);
    expect(resolveProviderBackoffJitterPct("0")).toBe(0);
    expect(resolveProviderBackoffJitterPct("15")).toBe(15);
    expect(resolveProviderBackoffJitterPct("80")).toBe(30);
  });
});

describe("provider overload backoff jitter", () => {
  const originalEnv = process.env[PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV];

  beforeEach(() => {
    delete process.env[PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV];
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env[PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV];
    else process.env[PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV] = originalEnv;
  });

  it("preserves exact [120, 300, 600, 1200, 1200, 1200] schedule when jitter env is unset", () => {
    expect([1, 2, 3, 4, 5, 6].map(computeOverloadCooldownSec)).toEqual([120, 300, 600, 1200, 1200, 1200]);
  });

  it("applies bounded symmetric jitter via env without exceeding 1200s or violating 15s floor", () => {
    process.env[PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV] = "15";

    expect(applyOverloadCooldownJitter(120, { random: () => 0 })).toBe(102);
    expect(applyOverloadCooldownJitter(120, { random: () => 0.5 })).toBe(120);
    expect(applyOverloadCooldownJitter(120, { random: () => 1 })).toBe(138);
    expect(applyOverloadCooldownJitter(1200, { random: () => 1 })).toBe(1200);
    expect(applyOverloadCooldownJitter(10, { jitterPct: 30, random: () => 0 })).toBe(15);
  });

  it("never drops below explicit retryAfterMs floor (capped at 1200s)", () => {
    process.env[PAPERWORK_PROVIDER_BACKOFF_JITTER_PCT_ENV] = "30";

    expect(computeOverloadCooldownSec(1, { retryAfterMs: 115_000, random: () => 0 })).toBe(115);
    expect(computeOverloadCooldownSec(1, { retryAfterMs: 240_000, random: () => 0 })).toBe(240);
    expect(computeOverloadCooldownSec(4, { retryAfterMs: 2_000_000, random: () => 0 })).toBe(1200);
  });
});
