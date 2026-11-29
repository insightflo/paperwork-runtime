import { describe, expect, it } from "vitest";
import {
  buildCompactHeartbeatDigest,
  DEFAULT_MAX_DIGEST_CHARS,
  DEFAULT_MAX_DIGEST_RUNS,
  type HeartbeatRunDigestEntry,
} from "../services/heartbeat-digest.js";

function run(overrides: Partial<HeartbeatRunDigestEntry>): HeartbeatRunDigestEntry {
  return {
    runId: "run-default",
    status: "completed",
    summary: "summary",
    finishedAtMs: 1_000,
    ...overrides,
  };
}

describe("buildCompactHeartbeatDigest", () => {
  it("returns an empty digest for empty input", () => {
    expect(buildCompactHeartbeatDigest([])).toEqual({
      digest: "",
      includedRuns: 0,
      omittedRuns: 0,
      totalTokensRepresented: 0,
      truncated: false,
    });
  });

  it("sorts newest first and breaks equal timestamps by ascending run id", () => {
    const result = buildCompactHeartbeatDigest([
      run({ runId: "run-z-9999", summary: "older", finishedAtMs: 1_000 }),
      run({ runId: "run-b-2222", summary: "tie b", finishedAtMs: 3_000 }),
      run({ runId: "run-a-1111", summary: "tie a", finishedAtMs: 3_000 }),
      run({ runId: "run-c-3333", summary: "oldest", finishedAtMs: 500 }),
    ]);

    expect(result.digest).toBe([
      "- [completed] run-a-11: tie a",
      "- [completed] run-b-22: tie b",
      "- [completed] run-z-99: older",
      "- [completed] run-c-33: oldest",
    ].join("\n"));
    expect(result.includedRuns).toBe(4);
    expect(result.omittedRuns).toBe(0);
  });

  it("caps included runs and adds an omitted-count footer", () => {
    const result = buildCompactHeartbeatDigest([
      run({ runId: "run-1-aaaa", summary: "first", finishedAtMs: 4_000 }),
      run({ runId: "run-2-bbbb", summary: "second", finishedAtMs: 3_000 }),
      run({ runId: "run-3-cccc", summary: "third", finishedAtMs: 2_000 }),
      run({ runId: "run-4-dddd", summary: "fourth", finishedAtMs: 1_000 }),
    ], { maxRuns: 2 });

    expect(result.includedRuns).toBe(2);
    expect(result.omittedRuns).toBe(2);
    expect(result.digest).toBe([
      "- [completed] run-1-aa: first",
      "- [completed] run-2-bb: second",
      "... 2 more runs omitted",
    ].join("\n"));
  });

  it("sums only non-negative token counts from included runs", () => {
    const result = buildCompactHeartbeatDigest([
      run({ runId: "run-1-aaaa", tokensUsed: 120, finishedAtMs: 4_000 }),
      run({ runId: "run-2-bbbb", tokensUsed: -50, finishedAtMs: 3_000 }),
      run({ runId: "run-3-cccc", tokensUsed: 30.5, finishedAtMs: 2_000 }),
      run({ runId: "run-4-dddd", finishedAtMs: 1_500 }),
      run({ runId: "run-5-eeee", tokensUsed: 999, finishedAtMs: 1_000 }),
    ], { maxRuns: 4 });

    expect(result.totalTokensRepresented).toBe(150.5);
  });

  it("trims summaries in rendered lines", () => {
    const result = buildCompactHeartbeatDigest([
      run({ runId: "run-1-aaaa", status: "failed", summary: "  trimmed output  " }),
    ]);

    expect(result.digest).toBe("- [failed] run-1-aa: trimmed output");
  });

  it("clamps digest output to maxChars and marks it truncated", () => {
    const result = buildCompactHeartbeatDigest([
      run({ runId: "run-1-aaaa", summary: "x".repeat(200), finishedAtMs: 2_000 }),
      run({ runId: "run-2-bbbb", summary: "y".repeat(200), finishedAtMs: 1_000 }),
    ], { maxChars: 80 });

    expect(result.digest.length).toBe(80);
    expect(result.truncated).toBe(true);
    expect(result.includedRuns).toBe(2);
  });

  it("uses the default limits when options are omitted", () => {
    const runs = Array.from({ length: DEFAULT_MAX_DIGEST_RUNS + 1 }, (_, index) => run({
      runId: `run-${index}-aaaa`,
      finishedAtMs: 10_000 - index,
    }));
    const result = buildCompactHeartbeatDigest(runs);

    expect(result.includedRuns).toBe(DEFAULT_MAX_DIGEST_RUNS);
    expect(result.omittedRuns).toBe(1);
    expect(result.digest.length).toBeLessThanOrEqual(DEFAULT_MAX_DIGEST_CHARS);
  });

  it("collapses summary line breaks into single spaces", () => {
    const result = buildCompactHeartbeatDigest([
      run({
        runId: "run-1-aaaa",
        summary: "first line\r\nsecond line\nthird line\rfourth line",
      }),
    ]);

    expect(result.digest).toBe("- [completed] run-1-aa: first line second line third line fourth line");
  });

  it("uses default limits for non-finite maxRuns and maxChars", () => {
    const runs = Array.from({ length: DEFAULT_MAX_DIGEST_RUNS + 1 }, (_, index) => run({
      runId: `run-${index}-aaaa`,
      summary: "x".repeat(500),
      finishedAtMs: 10_000 - index,
    }));

    for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = buildCompactHeartbeatDigest(runs, { maxRuns: limit, maxChars: limit });

      expect(result.includedRuns).toBe(DEFAULT_MAX_DIGEST_RUNS);
      expect(result.omittedRuns).toBe(1);
      expect(result.digest.length).toBe(DEFAULT_MAX_DIGEST_CHARS);
      expect(result.truncated).toBe(true);
    }
  });
});
