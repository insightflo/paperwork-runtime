import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  computeRollingPrefixHashes,
  findLongestSharedPrefixIndex,
  type PrefixHashEntry,
  type PrefixSegment,
} from "../services/prompt-prefix-hasher.js";

function sha256Hex24(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}

function normalizedJoinedPrefix(segments: readonly PrefixSegment[]): string {
  return segments
    .map((segment) => {
      const normalized = segment.text.replace(/\r\n/g, "\n");
      return `${normalized.length}:${normalized}`;
    })
    .join("\n\0\n");
}

function entriesFor(segments: readonly PrefixSegment[]): PrefixHashEntry[] {
  return computeRollingPrefixHashes(segments);
}

describe("computeRollingPrefixHashes", () => {
  it("returns an empty array for empty segments", () => {
    expect(computeRollingPrefixHashes([])).toEqual([]);
  });

  it("computes deterministic rolling hashes with CRLF normalization", () => {
    const segments: PrefixSegment[] = [
      { id: "system", text: "alpha\r\nbeta" },
      { id: "task", text: "gamma\r\ndelta" },
    ];
    const lfSegments: PrefixSegment[] = [
      { id: "system", text: "alpha\nbeta" },
      { id: "task", text: "gamma\ndelta" },
    ];

    const result = entriesFor(segments);

    expect(result).toEqual(entriesFor(lfSegments));
    expect(result.map((entry) => entry.prefixHash)).toEqual([
      sha256Hex24(normalizedJoinedPrefix(lfSegments.slice(0, 1))),
      sha256Hex24(normalizedJoinedPrefix(lfSegments)),
    ]);
    expect(result.every((entry) => /^[0-9a-f]{24}$/.test(entry.prefixHash))).toBe(true);
  });

  it("preserves input order and reports accurate cumulative character counts", () => {
    const result = computeRollingPrefixHashes([
      { id: "first", text: "ab\r\ncd" },
      { id: "second", text: "xy" },
      { id: "third", text: "" },
    ]);

    expect(result.map((entry) => entry.id)).toEqual(["first", "second", "third"]);
    expect(result.map((entry) => entry.cumulativeChars)).toEqual([7, 14, 19]);
  });

  it("distinguishes segment boundaries that plain concatenation would merge", () => {
    const splitBefore = computeRollingPrefixHashes([
      { id: "a", text: "ab" },
      { id: "b", text: "c" },
    ]);
    const splitAfter = computeRollingPrefixHashes([
      { id: "a", text: "a" },
      { id: "b", text: "bc" },
    ]);

    expect(splitBefore[1]?.prefixHash).not.toBe(splitAfter[1]?.prefixHash);
  });
});

describe("findLongestSharedPrefixIndex", () => {
  it("returns -1 when either array is empty", () => {
    const entries = entriesFor([{ id: "one", text: "alpha" }]);

    expect(findLongestSharedPrefixIndex([], entries)).toBe(-1);
    expect(findLongestSharedPrefixIndex(entries, [])).toBe(-1);
    expect(findLongestSharedPrefixIndex([], [])).toBe(-1);
  });

  it("returns the last index of a partial shared prefix", () => {
    const left = entriesFor([
      { id: "one", text: "alpha" },
      { id: "two", text: "beta" },
      { id: "three", text: "gamma" },
    ]);
    const right = entriesFor([
      { id: "one", text: "alpha" },
      { id: "two", text: "beta" },
      { id: "three", text: "different" },
    ]);

    expect(findLongestSharedPrefixIndex(left, right)).toBe(1);
  });

  it("returns the final index for a full match including different lengths", () => {
    const sharedSegments: PrefixSegment[] = [
      { id: "one", text: "alpha" },
      { id: "two", text: "beta" },
    ];
    const left = entriesFor(sharedSegments);
    const right = entriesFor([
      ...sharedSegments,
      { id: "three", text: "gamma" },
    ]);

    expect(findLongestSharedPrefixIndex(left, right)).toBe(1);
    expect(findLongestSharedPrefixIndex(left, left)).toBe(1);
  });

  it("returns -1 when the arrays diverge at index 0", () => {
    const left = entriesFor([{ id: "one", text: "alpha" }]);
    const right = entriesFor([{ id: "one", text: "omega" }]);

    expect(findLongestSharedPrefixIndex(left, right)).toBe(-1);
  });
});
