import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  groupErrorOccurrences,
  normalizeErrorMessage,
  type ErrorOccurrence,
} from "../services/error-fingerprint-grouper.js";

function occurrence(id: string, message: string, timestampMs: number): ErrorOccurrence {
  return { id, message, timestampMs };
}

function fingerprintFor(normalizedMessage: string): string {
  return createHash("sha256").update(normalizedMessage, "utf8").digest("hex").slice(0, 16);
}

describe("normalizeErrorMessage", () => {
  it("trims whitespace and replaces UUID, timestamp, hex, and number noise", () => {
    expect(normalizeErrorMessage(
      "  Failure   request 550e8400-e29b-41d4-a716-446655440000 at 2026-01-02T03:04:05.123Z hash ABCDEF1234567890 tx 0XDEADBEEF attempt 42  ",
    )).toBe("Failure request <uuid> at <ts> hash <hex> tx <hex> attempt <num>");
  });

  it("masks space-separated timestamps with timezone offsets", () => {
    expect(normalizeErrorMessage(
      "Failure at 2026-01-02 03:04:05.123 +09:00 retry 42",
    )).toBe("Failure at <ts> retry <num>");
    expect(normalizeErrorMessage(
      "Failure at 2026-01-02 03:04:05+0900 retry 42",
    )).toBe("Failure at <ts> retry <num>");
  });

  it("uses the documented sha256 fingerprint prefix", () => {
    const groups = groupErrorOccurrences([occurrence("sample", "foo", 1)]);

    expect(groups[0]?.fingerprint).toBe("2c26b46b68ffc68f");
  });
});

describe("groupErrorOccurrences", () => {
  it("returns an empty array for empty input", () => {
    expect(groupErrorOccurrences([])).toEqual([]);
  });

  it("groups errors differing only by UUID, timestamp, number, and hex noise", () => {
    const groups = groupErrorOccurrences([
      occurrence(
        "first",
        "Failure 550e8400-e29b-41d4-a716-446655440000 at 2026-01-02T03:04:05.123Z hash abcdef1234567890 attempt 12",
        1_000,
      ),
      occurrence(
        "second",
        "  Failure   6f9619ff-8b86-d011-b42d-00c04fc964ff at 2026-02-03T04:05:06Z hash 0123456789abcdef attempt 99  ",
        2_000,
      ),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      normalizedMessage: "Failure <uuid> at <ts> hash <hex> attempt <num>",
      count: 2,
      sampleIds: ["first", "second"],
      firstSeenMs: 1_000,
      lastSeenMs: 2_000,
    });
  });

  it("caps sample ids and keeps them in chronological timestamp order", () => {
    const groups = groupErrorOccurrences([
      occurrence("late", "same failure", 300),
      occurrence("early", "same failure", 100),
      occurrence("middle", "same failure", 200),
    ], 2);

    expect(groups[0]).toMatchObject({
      count: 3,
      sampleIds: ["early", "middle"],
      firstSeenMs: 100,
      lastSeenMs: 300,
    });
  });

  it("keeps at least one sample id when maxSampleIds is below one", () => {
    const groups = groupErrorOccurrences([
      occurrence("only", "same failure", 100),
    ], 0);

    expect(groups[0]?.sampleIds).toEqual(["only"]);
  });

  it("tracks firstSeenMs and lastSeenMs across unordered occurrences", () => {
    const groups = groupErrorOccurrences([
      occurrence("newest", "same failure", 950),
      occurrence("middle", "same failure", 500),
      occurrence("oldest", "same failure", 50),
    ]);

    expect(groups[0]).toMatchObject({
      firstSeenMs: 50,
      lastSeenMs: 950,
    });
  });

  it("sorts groups by count descending then lastSeenMs descending", () => {
    const groups = groupErrorOccurrences([
      occurrence("frequent-old", "frequent failure", 100),
      occurrence("recent", "recent failure", 1_000),
      occurrence("frequent-new", "frequent failure", 200),
      occurrence("stale", "stale failure", 300),
    ]);

    expect(groups.map((group) => group.normalizedMessage)).toEqual([
      "frequent failure",
      "recent failure",
      "stale failure",
    ]);
  });

  it("uses fingerprint ascending as the final deterministic sort key", () => {
    const groups = groupErrorOccurrences([
      occurrence("beta", "beta failure", 1_000),
      occurrence("alpha", "alpha failure", 1_000),
    ]);
    const expectedFingerprints = ["alpha failure", "beta failure"]
      .map(fingerprintFor)
      .sort();

    expect(groups.map((group) => group.fingerprint)).toEqual(expectedFingerprints);
  });
});
