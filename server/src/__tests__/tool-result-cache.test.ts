import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_CACHED_RESULT_CHARS,
  DEFAULT_TOOL_CACHE_TTL_MS,
  canCacheToolResult,
  lookupToolResultCache,
  type CachedToolEntry,
} from "../services/tool-result-cache.js";

const baseEntry: CachedToolEntry = {
  key: "read-file:/tmp/example.ts",
  value: "cached tool result",
  storedAtMs: 100_000,
  mutationEpoch: 7,
};

describe("lookupToolResultCache", () => {
  it("returns a hit for a fresh entry in the current mutation epoch", () => {
    expect(lookupToolResultCache(baseEntry, 100_001, 7)).toEqual({
      hit: true,
      value: "cached tool result",
      reason: "hit",
    });
  });

  it("returns a miss when no entry exists", () => {
    expect(lookupToolResultCache(undefined, 100_001, 7)).toEqual({
      hit: false,
      value: null,
      reason: "miss",
    });
  });

  it("keeps the entry live immediately before the TTL boundary", () => {
    const nowMs = baseEntry.storedAtMs + DEFAULT_TOOL_CACHE_TTL_MS - 1;

    expect(lookupToolResultCache(baseEntry, nowMs, 7)).toEqual({
      hit: true,
      value: "cached tool result",
      reason: "hit",
    });
  });

  it("expires the entry exactly at the TTL boundary", () => {
    const nowMs = baseEntry.storedAtMs + DEFAULT_TOOL_CACHE_TTL_MS;

    expect(lookupToolResultCache(baseEntry, nowMs, 7)).toEqual({
      hit: false,
      value: null,
      reason: "expired",
    });
  });

  it("uses a custom TTL boundary when provided", () => {
    const nowMs = baseEntry.storedAtMs + 1_000;

    expect(lookupToolResultCache(baseEntry, nowMs, 7, 1_000)).toEqual({
      hit: false,
      value: null,
      reason: "expired",
    });
    expect(lookupToolResultCache(baseEntry, nowMs, 7, 1_001)).toEqual({
      hit: true,
      value: "cached tool result",
      reason: "hit",
    });
  });

  it("invalidates a fresh entry when the mutation epoch differs", () => {
    expect(lookupToolResultCache(baseEntry, 100_001, 8)).toEqual({
      hit: false,
      value: null,
      reason: "epoch_mismatch",
    });
  });
});

describe("canCacheToolResult", () => {
  it("allows a non-empty read-only result within the default size limit", () => {
    expect(canCacheToolResult(true, "small result")).toBe(true);
    expect(canCacheToolResult(true, "x".repeat(DEFAULT_MAX_CACHED_RESULT_CHARS))).toBe(true);
  });

  it("rejects write-capable results", () => {
    expect(canCacheToolResult(false, "small result")).toBe(false);
  });

  it("rejects empty results", () => {
    expect(canCacheToolResult(true, "")).toBe(false);
  });

  it("rejects results over the size limit", () => {
    expect(canCacheToolResult(true, "x".repeat(DEFAULT_MAX_CACHED_RESULT_CHARS + 1))).toBe(false);
    expect(canCacheToolResult(true, "12345", 4)).toBe(false);
  });

  it("allows results exactly at a custom size limit", () => {
    expect(canCacheToolResult(true, "1234", 4)).toBe(true);
  });
});
