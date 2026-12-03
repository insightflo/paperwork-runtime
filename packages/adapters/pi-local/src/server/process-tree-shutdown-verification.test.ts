import { describe, expect, it } from "vitest";
import { shutdownProcessTree, type ProcessTableEntry } from "@paperclipai/adapter-utils/process-tree-shutdown";

type SignalCall = { pid: number; signal: string };

function entry(
  pid: number,
  ppid: number,
  startTimeMs: number,
  pgid: number,
  sessionId = pgid,
): ProcessTableEntry {
  return { pid, ppid, startTimeMs, pgid, sessionId };
}

function fakeClock(start = 10_000) {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => { now += ms; },
  };
}

describe("shutdownProcessTree verified completion", () => {
  it("keeps a pre-enumerated setsid descendant owned after reparenting and verifies its death", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const terminated = new Set<number>();
    const killed = new Set<number>();
    let lookups = 0;
    const rowsAfterTerm = () => [
      ...(terminated.has(100) ? [] : [entry(100, 1, 5_000, 100, 100)]),
      ...(terminated.has(101) ? [] : [entry(101, 100, 6_000, 100, 100)]),
      ...(killed.has(102) ? [] : [entry(102, 1, 7_000, 102, 102)]),
    ];
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 20, hardBoundMs: 160, rootStartedAtMs: 5_000, rootPgid: 100 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => {
          lookups += 1;
          if (lookups === 1) {
            return [
              entry(100, 1, 5_000, 100, 100),
              entry(101, 100, 6_000, 100, 100),
              entry(102, 101, 7_000, 102, 102),
            ];
          }
          return rowsAfterTerm();
        },
        signal: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === -100 && signal === "SIGTERM") {
            terminated.add(100);
            terminated.add(101);
          } else if (signal === "SIGTERM") {
            terminated.add(pid);
          }
          if (signal === "SIGKILL") killed.add(pid);
        },
      },
    );

    expect(signals.filter((call) => call.signal === "SIGTERM").map((call) => call.pid)).toEqual([-100, 102]);
    expect(signals.filter((call) => call.signal === "SIGKILL").map((call) => call.pid)).toEqual([102]);
    expect(result.complete).toBe(true);
    expect(result.bounded).toBe(true);
    expect(result.survivors).toBe(0);
    expect(result.errors).toEqual([]);
  });

  it("reports a bounded incomplete shutdown with survivors when a verified process cannot be killed", async () => {
    const clock = fakeClock();
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 20, hardBoundMs: 80, rootStartedAtMs: 5_000, rootPgid: 100 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => [entry(100, 1, 5_000, 100, 100), entry(101, 100, 6_000, 100, 100)],
        signal: () => { throw new Error("EPERM"); },
      },
    );

    expect(result.complete).toBe(false);
    expect(result.bounded).toBe(true);
    expect(result.survivors).toBeGreaterThanOrEqual(1);
    expect(result.elapsedMs).toBeLessThanOrEqual(80);
    expect(result.errors.join("\n")).toContain("EPERM");
  });

  it("returns a bounded failure instead of hanging when the process table lookup never resolves", async () => {
    const startedAt = Date.now();
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 10, hardBoundMs: 30, rootStartedAtMs: 5_000, rootPgid: 100 },
      {
        platform: "linux",
        listProcesses: () => new Promise<ProcessTableEntry[]>(() => {}),
        signal: () => {},
      },
    );

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(result.complete).toBe(false);
    expect(result.bounded).toBe(true);
    expect(result.survivors).toBeGreaterThanOrEqual(1);
    expect(result.errors.join("\n")).toContain("process table lookup");
  });

  it("does not send SIGKILL when every owned process is verified gone after SIGTERM", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    let lookups = 0;
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 20, hardBoundMs: 100, rootStartedAtMs: 5_000, rootPgid: 100 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => {
          lookups += 1;
          return lookups === 1 ? [entry(100, 1, 5_000, 100, 100)] : [];
        },
        signal: (pid, signal) => { signals.push({ pid, signal }); },
      },
    );

    expect(signals).toEqual([{ pid: -100, signal: "SIGTERM" }]);
    expect(result.complete).toBe(true);
    expect(result.bounded).toBe(true);
    expect(result.survivors).toBe(0);
  });
});
