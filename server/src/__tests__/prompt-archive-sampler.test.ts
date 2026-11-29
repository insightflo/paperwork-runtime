import { describe, expect, it } from "vitest";
import {
  samplePromptArchive,
  type ArchivePromptEntry,
} from "../services/prompt-archive-sampler.js";

function archiveEntry(
  id: string,
  timestampMs: number,
  text: string,
  priority?: "high" | "normal",
): ArchivePromptEntry {
  if (priority === undefined) return { id, timestampMs, text };
  return { id, timestampMs, text, priority };
}

describe("samplePromptArchive", () => {
  it("returns an empty result for empty input or non-positive limits", () => {
    expect(samplePromptArchive([], { maxChars: 10, maxEntries: 2 })).toEqual({
      kept: [],
      droppedIds: [],
      totalChars: 0,
      truncatedCount: 0,
    });

    const entries = [
      archiveEntry("older", 10, "aaaa"),
      archiveEntry("newer", 20, "bbbb"),
    ];
    const expected = {
      kept: [],
      droppedIds: ["older", "newer"],
      totalChars: 0,
      truncatedCount: 2,
    };

    expect(samplePromptArchive(entries, { maxChars: 0, maxEntries: 2 })).toEqual(expected);
    expect(samplePromptArchive(entries, { maxChars: 10, maxEntries: 0 })).toEqual(expected);
    expect(samplePromptArchive(entries, { maxChars: -1, maxEntries: -2 })).toEqual(expected);
  });

  it("keeps every entry when the archive fits completely", () => {
    const entries = [
      archiveEntry("first", 10, "aaaa"),
      archiveEntry("second", 20, "bbbb"),
      archiveEntry("third", 30, "cccc"),
    ];

    expect(samplePromptArchive(entries, { maxChars: 12, maxEntries: 3 })).toEqual({
      kept: entries,
      droppedIds: [],
      totalChars: 12,
      truncatedCount: 0,
    });
  });

  it("keeps the latest entry by default and drops overflow deterministically", () => {
    const entries = [
      archiveEntry("first", 10, "aaaa"),
      archiveEntry("second", 20, "bbbb"),
      archiveEntry("latest", 30, "cccc"),
    ];
    const options = { maxChars: 4, maxEntries: 3 };
    const result = samplePromptArchive(entries, options);

    expect(result).toEqual({
      kept: [entries[2]],
      droppedIds: ["first", "second"],
      totalChars: 4,
      truncatedCount: 2,
    });
    expect(samplePromptArchive(entries, options)).toEqual(result);
  });

  it("retains oldest and newest anchors when alwaysKeepOldest is true", () => {
    const entries = [
      archiveEntry("oldest", 10, "aaa"),
      archiveEntry("middle", 20, "bbb"),
      archiveEntry("newest", 30, "ccc"),
    ];

    expect(samplePromptArchive(entries, {
      maxChars: 6,
      maxEntries: 3,
      alwaysKeepOldest: true,
    })).toEqual({
      kept: [entries[0], entries[2]],
      droppedIds: ["middle"],
      totalChars: 6,
      truncatedCount: 1,
    });
  });

  it("lets high-priority entries win over normal entries within budget", () => {
    const entries = [
      archiveEntry("normal-old", 10, "aaaa"),
      archiveEntry("high-old", 20, "bbbb", "high"),
      archiveEntry("normal-new", 30, "cccc"),
      archiveEntry("high-new", 40, "dddd", "high"),
    ];

    expect(samplePromptArchive(entries, {
      maxChars: 8,
      maxEntries: 2,
      alwaysKeepLatest: false,
    })).toEqual({
      kept: [entries[1], entries[3]],
      droppedIds: ["normal-old", "normal-new"],
      totalChars: 8,
      truncatedCount: 2,
    });
  });

  it("uses a deterministic index step for evenly spaced normal entries", () => {
    const entries = [
      archiveEntry("first", 10, "aa"),
      archiveEntry("second", 20, "bb"),
      archiveEntry("third", 30, "cc"),
      archiveEntry("fourth", 40, "dd"),
    ];

    expect(samplePromptArchive(entries, {
      maxChars: 4,
      maxEntries: 2,
      alwaysKeepLatest: false,
    })).toEqual({
      kept: [entries[0], entries[2]],
      droppedIds: ["second", "fourth"],
      totalChars: 4,
      truncatedCount: 2,
    });
  });

  it("skips oversized high-priority entries without blocking smaller ones", () => {
    const entries = [
      archiveEntry("small-high", 10, "aa", "high"),
      archiveEntry("normal", 20, "bb"),
      archiveEntry("large-high", 30, "ccccc", "high"),
    ];

    expect(samplePromptArchive(entries, {
      maxChars: 4,
      maxEntries: 2,
      alwaysKeepLatest: false,
    })).toEqual({
      kept: [entries[0], entries[1]],
      droppedIds: ["large-high"],
      totalChars: 4,
      truncatedCount: 1,
    });
  });

  it("uses original input order as a stable tie-break for equal timestamps", () => {
    const entries = [
      archiveEntry("tie-first", 10, "aa"),
      archiveEntry("tie-second", 10, "bb"),
      archiveEntry("later", 20, "cc"),
    ];

    const result = samplePromptArchive(entries, {
      maxChars: 6,
      maxEntries: 3,
      alwaysKeepLatest: false,
    });

    expect(result.kept.map((entry) => entry.id)).toEqual([
      "tie-first",
      "tie-second",
      "later",
    ]);
  });

  it("preserves chronological order in kept and droppedIds with accurate counts", () => {
    const entries = [
      archiveEntry("latest", 40, "dddd"),
      archiveEntry("oldest", 10, "aaaa"),
      archiveEntry("high", 20, "bbbb", "high"),
      archiveEntry("middle", 30, "cccc"),
    ];

    const result = samplePromptArchive(entries, {
      maxChars: 8,
      maxEntries: 2,
      alwaysKeepLatest: false,
    });

    expect(result.kept.map((entry) => entry.id)).toEqual(["oldest", "high"]);
    expect(result.droppedIds).toEqual(["middle", "latest"]);
    expect(result.totalChars).toBe(8);
    expect(result.truncatedCount).toBe(2);
  });
});
