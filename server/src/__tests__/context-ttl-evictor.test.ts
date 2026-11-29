import { describe, expect, it } from "vitest";
import { evictStaleContextEntries } from "../services/context-ttl-evictor.js";

describe("evictStaleContextEntries", () => {
  it("returns an empty result for empty input", () => {
    expect(evictStaleContextEntries([], { nowMs: 1_000 })).toEqual({
      keptIds: [],
      expiredIds: [],
      capacityEvictedIds: [],
      keptBytes: 0,
      reclaimedBytes: 0,
    });
  });

  it("expires non-pinned entries at the exact TTL boundary", () => {
    const result = evictStaleContextEntries([
      { id: "boundary", updatedAtMs: 1_000, ttlMs: 500, sizeBytes: 10 },
      { id: "unexpired", updatedAtMs: 1_000, ttlMs: 501, sizeBytes: 20 },
    ], { nowMs: 1_500 });

    expect(result.expiredIds).toEqual(["boundary"]);
    expect(result.keptIds).toEqual(["unexpired"]);
    expect(result.capacityEvictedIds).toEqual([]);
    expect(result.keptBytes).toBe(20);
    expect(result.reclaimedBytes).toBe(10);
  });

  it("expires non-pinned entries with non-positive TTL even when updated in the future", () => {
    const result = evictStaleContextEntries([
      { id: "zero-ttl", updatedAtMs: 2_000, ttlMs: 0, sizeBytes: 5 },
      { id: "negative-ttl", updatedAtMs: 2_000, ttlMs: -1, sizeBytes: 7 },
      { id: "positive-ttl", updatedAtMs: 2_000, ttlMs: 1, sizeBytes: 11 },
    ], { nowMs: 1_000 });

    expect(result.expiredIds).toEqual(["zero-ttl", "negative-ttl"]);
    expect(result.keptIds).toEqual(["positive-ttl"]);
    expect(result.reclaimedBytes).toBe(12);
  });

  it("keeps pinned entries immune to both TTL and capacity eviction", () => {
    const result = evictStaleContextEntries([
      { id: "pinned", updatedAtMs: 0, ttlMs: 1, sizeBytes: 100, pinned: true },
      { id: "plain", updatedAtMs: 500, ttlMs: 10_000, sizeBytes: 50 },
    ], { nowMs: 1_000, maxTotalBytes: 10 });

    expect(result.expiredIds).toEqual([]);
    expect(result.capacityEvictedIds).toEqual(["plain"]);
    expect(result.keptIds).toEqual(["pinned"]);
    expect(result.keptBytes).toBe(100);
    expect(result.reclaimedBytes).toBe(50);
  });

  it("evicts capacity survivors oldest first, breaks updatedAt ties by id, and keeps input order", () => {
    const result = evictStaleContextEntries([
      { id: "young", updatedAtMs: 300, ttlMs: 10_000, sizeBytes: 80 },
      { id: "b-tie", updatedAtMs: 200, ttlMs: 10_000, sizeBytes: 80 },
      { id: "z-old", updatedAtMs: 100, ttlMs: 10_000, sizeBytes: 80 },
      { id: "a-tie", updatedAtMs: 200, ttlMs: 10_000, sizeBytes: 80 },
    ], { nowMs: 1_000, maxTotalBytes: 170 });

    expect(result.capacityEvictedIds).toEqual(["z-old", "a-tie"]);
    expect(result.keptIds).toEqual(["young", "b-tie"]);
    expect(result.expiredIds).toEqual([]);
    expect(result.keptBytes).toBe(160);
    expect(result.reclaimedBytes).toBe(160);
  });

  it("treats a NaN maxTotalBytes limit as zero instead of disabling capacity eviction", () => {
    const result = evictStaleContextEntries([
      { id: "young", updatedAtMs: 300, ttlMs: 10_000, sizeBytes: 20 },
      { id: "old", updatedAtMs: 100, ttlMs: 10_000, sizeBytes: 10 },
    ], { nowMs: 1_000, maxTotalBytes: Number.NaN });

    expect(result.capacityEvictedIds).toEqual(["old", "young"]);
    expect(result.keptIds).toEqual([]);
    expect(result.keptBytes).toBe(0);
    expect(result.reclaimedBytes).toBe(30);
  });

  it("sanitizes entry sizes before byte accounting", () => {
    const result = evictStaleContextEntries([
      { id: "expired-fraction", updatedAtMs: 0, ttlMs: 100, sizeBytes: 10.9 },
      { id: "kept-fraction", updatedAtMs: 900, ttlMs: 1_000, sizeBytes: 4.9 },
      { id: "negative", updatedAtMs: 900, ttlMs: 1_000, sizeBytes: -20 },
      { id: "infinite", updatedAtMs: 900, ttlMs: 1_000, sizeBytes: Number.POSITIVE_INFINITY },
    ], { nowMs: 1_000 });

    expect(result.expiredIds).toEqual(["expired-fraction"]);
    expect(result.keptIds).toEqual(["kept-fraction", "negative", "infinite"]);
    expect(result.keptBytes).toBe(4);
    expect(result.reclaimedBytes).toBe(10);
  });
});
