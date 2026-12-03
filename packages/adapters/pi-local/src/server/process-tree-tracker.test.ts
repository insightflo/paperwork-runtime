import { describe, expect, it } from "vitest";
import { createPiProcessOwnershipTracker } from "@paperclipai/adapter-utils/process-tree-tracker";
import type { ProcessTableEntry } from "@paperclipai/adapter-utils/process-tree-table";

function entry(
  pid: number,
  ppid: number,
  startTimeMs: number,
  pgid: number,
  sessionId = pgid,
): ProcessTableEntry {
  return { pid, ppid, startTimeMs, pgid, sessionId };
}

describe("createPiProcessOwnershipTracker", () => {
  it("accumulates a setsid daemon once seen before it reparents", async () => {
    const scans = [
      [entry(100, 1, 5_000, 100, 100)],
      [
        entry(100, 1, 5_000, 100, 100),
        entry(101, 100, 6_000, 100, 100),
        entry(102, 101, 7_000, 102, 102),
      ],
      [
        entry(100, 1, 5_000, 100, 100),
        entry(102, 1, 7_000, 102, 102),
      ],
    ];
    const tracker = createPiProcessOwnershipTracker(
      { pid: 100, rootStartedAtMs: 5_000, rootPgid: 100, pollIntervalMs: 1_000 },
      { listProcesses: async () => scans.shift() ?? [] },
    );

    tracker.start();
    await tracker.scanNow();
    await tracker.scanNow();
    tracker.stop();

    expect(tracker.snapshot().members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pid: 100, startTimeMs: 5_000, pgid: 100 }),
        expect.objectContaining({ pid: 101, startTimeMs: 6_000, pgid: 100 }),
        expect.objectContaining({ pid: 102, startTimeMs: 7_000, pgid: 102 }),
      ]),
    );
  });

  it("records process-table polling errors instead of silently claiming continuous coverage", async () => {
    const tracker = createPiProcessOwnershipTracker(
      { pid: 100, rootStartedAtMs: 5_000, rootPgid: 100, pollIntervalMs: 1_000 },
      { listProcesses: async () => { throw new Error("ps exploded"); } },
    );

    tracker.start();
    await tracker.scanNow();
    tracker.stop();

    expect(tracker.snapshot().errors.join("\n")).toContain("ps exploded");
  });
});
