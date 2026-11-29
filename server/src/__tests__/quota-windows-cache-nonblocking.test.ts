import type { ProviderQuotaResult } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  pending: vi.fn(() => [{ provider: "openai", ok: false, error: "pending", windows: [] }]),
}));
vi.mock("../services/quota-windows.js", () => ({
  fetchAllQuotaWindows: vi.fn(),
  createQuotaWindowsRefreshPendingResults: h.pending,
}));

import {
  QUOTA_WINDOWS_FRESH_MS as FRESH_MS,
  QUOTA_WINDOWS_MAX_ENTRIES,
  QUOTA_WINDOWS_MAX_STALE_MS as STALE_MS,
  createQuotaWindowsCache,
  createSingleFlightSwrCache,
} from "../services/quota-windows-cache.js";


type Payload = ProviderQuotaResult[];
type Fetch = (key: string) => Promise<Payload>;
const payload = (version: number): Payload => [{ provider: "openai", source: `v${version}`, ok: true, windows: [] }];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeNonBlockingCache(fetch: Fetch, pendingGraceMs = 5) {
  const clock = createClock();
  const cache = createSingleFlightSwrCache<Payload>({
    fetch,
    freshMs: FRESH_MS,
    maxStaleMs: STALE_MS,
    maxEntries: QUOTA_WINDOWS_MAX_ENTRIES,
    now: clock.now,
    serveStaleBeyondMax: true,
    pendingValue: () => payload(0),
    pendingGraceMs,
  });
  return { cache, clock };
}

describe("non-blocking quota-windows cache behavior", () => {
  it("returns a pending result on a slow cold miss while exactly one upstream refresh continues", async () => {
    const upstream = deferred<Payload>();
    const fetch = vi.fn<Fetch>(() => upstream.promise);
    const { cache } = makeNonBlockingCache(fetch);

    expect(await cache.get("company-1")).toEqual(payload(0));
    expect(await cache.get("company-1")).toEqual(payload(0));
    expect(fetch).toHaveBeenCalledTimes(1);

    upstream.resolve(payload(1));
    await flush();
    expect(await cache.get("company-1")).toEqual(payload(1));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("still returns fast upstream data when it wins the short cold-miss grace race", async () => {
    const fetch = vi.fn<Fetch>().mockResolvedValue(payload(1));
    const { cache } = makeNonBlockingCache(fetch, 50);

    expect(await cache.get("company-1")).toEqual(payload(1));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("serves stale data beyond the legacy max-stale window instead of blocking on a slow refresh", async () => {
    const refresh = deferred<Payload>();
    const fetch = vi.fn<Fetch>()
      .mockResolvedValueOnce(payload(1))
      .mockImplementationOnce(() => refresh.promise);
    const { cache, clock } = makeNonBlockingCache(fetch);
    await cache.get("company-1");

    clock.advance(STALE_MS + 1_000);
    expect(await cache.get("company-1")).toEqual(payload(1));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await Promise.all([cache.get("company-1"), cache.get("company-1")])).toEqual([payload(1), payload(1)]);
    expect(fetch).toHaveBeenCalledTimes(2);

    refresh.resolve(payload(2));
    await flush();
    expect(await cache.get("company-1")).toEqual(payload(2));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps forceRefresh as a deduplicated blocking refresh even when pending fallback is enabled", async () => {
    const forced = deferred<Payload>();
    const fetch = vi.fn<Fetch>()
      .mockResolvedValueOnce(payload(1))
      .mockImplementationOnce(() => forced.promise);
    const { cache } = makeNonBlockingCache(fetch);
    await cache.get("company-1");

    let settled = false;
    const waiting = cache.get("company-1", { forceRefresh: true }).then((value) => {
      settled = true;
      return value;
    });
    await flush();
    expect(settled).toBe(false);
    forced.resolve(payload(2));
    expect(await waiting).toEqual(payload(2));
  });

  it("shares one slow provider probe across companies in the production quota cache", async () => {
    const upstream = deferred<Payload>();
    const fetch = vi.fn(() => upstream.promise);
    const cache = createQuotaWindowsCache({ fetch, pendingGraceMs: 5 });

    expect(await cache.get("company-1")).toEqual(h.pending());
    expect(await cache.get("company-2")).toEqual(h.pending());
    expect(fetch).toHaveBeenCalledTimes(1);

    upstream.resolve(payload(1));
    await flush();
    expect(await cache.get("company-2")).toEqual(payload(1));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
