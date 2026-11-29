import { describe, expect, it } from "vitest";
import {
  resolvePinnedContext,
  type PinnedContextCandidate,
} from "../services/context-pin-resolver.js";

function candidate(
  overrides: Partial<PinnedContextCandidate> & { id: string },
): PinnedContextCandidate {
  return {
    tokens: 1,
    pinTier: "optional",
    updatedAtMs: 0,
    ...overrides,
  };
}

describe("resolvePinnedContext", () => {
  it("returns an empty resolution for an empty candidate list", () => {
    expect(resolvePinnedContext([], 100)).toEqual({
      pinnedIds: [],
      deferredIds: [],
      mandatoryTokens: 0,
      totalPinnedTokens: 0,
      exceedsBudget: false,
    });
  });

  it("pins every mandatory candidate and reports mandatory budget overflow", () => {
    const result = resolvePinnedContext([
      candidate({ id: "recommended", pinTier: "recommended", tokens: 1, updatedAtMs: 10 }),
      candidate({ id: "mandatory-a", pinTier: "mandatory", tokens: 7 }),
      candidate({ id: "mandatory-b", pinTier: "mandatory", tokens: 5 }),
    ], 10);

    expect(result).toEqual({
      pinnedIds: ["mandatory-a", "mandatory-b"],
      deferredIds: ["recommended"],
      mandatoryTokens: 12,
      totalPinnedTokens: 12,
      exceedsBudget: true,
    });
  });

  it("prioritizes recommended candidates before optional candidates", () => {
    const result = resolvePinnedContext([
      candidate({ id: "optional-new", pinTier: "optional", tokens: 5, updatedAtMs: 100 }),
      candidate({ id: "recommended-old", pinTier: "recommended", tokens: 5, updatedAtMs: 1 }),
      candidate({ id: "optional-small", pinTier: "optional", tokens: 1, updatedAtMs: 99 }),
    ], 5);

    expect(result.pinnedIds).toEqual(["recommended-old"]);
    expect(result.deferredIds).toEqual(["optional-new", "optional-small"]);
    expect(result.totalPinnedTokens).toBe(5);
  });

  it("uses recency within a tier and breaks ties by ascending id", () => {
    const result = resolvePinnedContext([
      candidate({ id: "z-tied", pinTier: "recommended", tokens: 5, updatedAtMs: 10 }),
      candidate({ id: "a-tied", pinTier: "recommended", tokens: 5, updatedAtMs: 10 }),
      candidate({ id: "newest", pinTier: "recommended", tokens: 5, updatedAtMs: 20 }),
    ], 10);

    expect(result.pinnedIds).toEqual(["a-tied", "newest"]);
    expect(result.deferredIds).toEqual(["z-tied"]);
  });

  it("preserves original input order in pinned and deferred ids", () => {
    const result = resolvePinnedContext([
      candidate({ id: "optional-first", pinTier: "optional", tokens: 2, updatedAtMs: 100 }),
      candidate({ id: "recommended-first", pinTier: "recommended", tokens: 4, updatedAtMs: 1 }),
      candidate({ id: "mandatory-middle", pinTier: "mandatory", tokens: 2 }),
      candidate({ id: "optional-last", pinTier: "optional", tokens: 4, updatedAtMs: 99 }),
      candidate({ id: "recommended-last", pinTier: "recommended", tokens: 4, updatedAtMs: 2 }),
    ], 12);

    expect(result.pinnedIds).toEqual([
      "optional-first",
      "recommended-first",
      "mandatory-middle",
      "recommended-last",
    ]);
    expect(result.deferredIds).toEqual(["optional-last"]);
    expect(result.mandatoryTokens).toBe(2);
    expect(result.totalPinnedTokens).toBe(12);
  });

  it("sanitizes token counts and the pin budget to non-negative integers", () => {
    const result = resolvePinnedContext([
      candidate({ id: "mandatory-fraction", pinTier: "mandatory", tokens: 2.9 }),
      candidate({ id: "recommended-negative", pinTier: "recommended", tokens: -3, updatedAtMs: 3 }),
      candidate({ id: "recommended-nan", pinTier: "recommended", tokens: Number.NaN, updatedAtMs: 2 }),
      candidate({ id: "optional-infinite", pinTier: "optional", tokens: Number.POSITIVE_INFINITY, updatedAtMs: 2 }),
      candidate({ id: "optional-fraction", pinTier: "optional", tokens: 2.8, updatedAtMs: 1 }),
    ], 4.9);

    expect(result).toEqual({
      pinnedIds: [
        "mandatory-fraction",
        "recommended-negative",
        "recommended-nan",
        "optional-infinite",
        "optional-fraction",
      ],
      deferredIds: [],
      mandatoryTokens: 2,
      totalPinnedTokens: 4,
      exceedsBudget: false,
    });
  });
});
