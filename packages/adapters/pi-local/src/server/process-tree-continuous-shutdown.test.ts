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

const rootMemory = { pid: 100, startTimeMs: 5_000, pgid: 100, sessionId: 100 };
const daemonMemory = { pid: 102, startTimeMs: 7_000, pgid: 102, sessionId: 102 };

describe("shutdownProcessTree continuous ownership", () => {
  it("signals the owned process group first and then an accumulated escaped daemon", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const terminated = new Set<number>();
    const rows = () => [
      ...(terminated.has(100) ? [] : [entry(100, 1, 5_000, 100, 100)]),
      ...(terminated.has(102) ? [] : [entry(102, 1, 7_000, 102, 102)]),
    ];
    const result = await shutdownProcessTree(
      {
        pid: 100,
        graceMs: 20,
        hardBoundMs: 120,
        rootStartedAtMs: 5_000,
        rootPgid: 100,
        ownedProcesses: [rootMemory, daemonMemory],
      },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => rows(),
        signal: (pid, signal) => {
          signals.push({ pid, signal });
          if (signal !== "SIGTERM") return;
          if (pid === -100) terminated.add(100);
          if (pid === 102) terminated.add(102);
        },
      },
    );

    expect(signals[0]).toEqual({ pid: -100, signal: "SIGTERM" });
    expect(signals).toContainEqual({ pid: 102, signal: "SIGTERM" });
    expect(signals).not.toContainEqual({ pid: 100, signal: "SIGTERM" });
    expect(result.complete).toBe(true);
    expect(result.survivors).toBe(0);
  });

  it("never signals an accumulated pid whose current start time proves recycling", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const terminated = new Set<number>();
    const rows = () => [
      ...(terminated.has(100) ? [] : [entry(100, 1, 5_000, 100, 100)]),
      entry(102, 1, 99_000, 102, 102),
    ];
    const result = await shutdownProcessTree(
      {
        pid: 100,
        graceMs: 20,
        hardBoundMs: 120,
        rootStartedAtMs: 5_000,
        rootPgid: 100,
        ownedProcesses: [rootMemory, daemonMemory],
      },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => rows(),
        signal: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === -100 && signal === "SIGTERM") terminated.add(100);
        },
      },
    );

    expect(signals).not.toContainEqual({ pid: 102, signal: "SIGTERM" });
    expect(signals).not.toContainEqual({ pid: 102, signal: "SIGKILL" });
    expect(result.complete).toBe(true);
  });

  it("reports complete:false with survivors for an accumulated daemon that cannot be killed", async () => {
    const clock = fakeClock();
    const terminated = new Set<number>();
    const result = await shutdownProcessTree(
      {
        pid: 100,
        graceMs: 20,
        hardBoundMs: 80,
        rootStartedAtMs: 5_000,
        rootPgid: 100,
        ownedProcesses: [rootMemory, daemonMemory],
      },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => [
          ...(terminated.has(100) ? [] : [entry(100, 1, 5_000, 100, 100)]),
          entry(102, 1, 7_000, 102, 102),
        ],
        signal: (pid, signal) => {
          if (pid === 102) throw new Error("simulated unkillable daemon");
          if (pid === -100 && signal === "SIGTERM") terminated.add(100);
        },
      },
    );

    expect(result.complete).toBe(false);
    expect(result.bounded).toBe(true);
    expect(result.survivors).toBe(1);
    expect(result.elapsedMs).toBeLessThanOrEqual(80);
    expect(result.errors.join("\n")).toContain("simulated unkillable daemon");
  });
  it("refuses verified completion when continuous ownership polling was degraded", async () => {
    const result = await shutdownProcessTree(
      {
        pid: 100,
        graceMs: 10,
        hardBoundMs: 60,
        rootStartedAtMs: 5_000,
        rootPgid: 100,
        ownedProcesses: [rootMemory],
        ownershipErrors: ["process ownership poll failed: ps exploded"],
      },
      {
        platform: "linux",
        listProcesses: async () => [],
        signal: () => {},
      },
    );

    expect(result.complete).toBe(false);
    expect(result.survivors).toBe(0);
    expect(result.errors.join("\n")).toContain("ps exploded");
  });

  it("never signals a recycled process group after the original leader exits", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const terminated = new Set<number>();
    const rows = () => [
      entry(300, 1, 50_000, 100, 100),
      ...(terminated.has(102) ? [] : [entry(102, 1, 7_000, 102, 102)]),
    ];
    const result = await shutdownProcessTree(
      {
        pid: 100,
        graceMs: 20,
        hardBoundMs: 120,
        rootStartedAtMs: 5_000,
        rootPgid: 100,
        ownedProcesses: [rootMemory, daemonMemory],
      },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => rows(),
        signal: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === 102 && signal === "SIGTERM") terminated.add(102);
        },
      },
    );

    expect(signals).toContainEqual({ pid: 102, signal: "SIGTERM" });
    expect(signals.some((call) => call.pid === -100)).toBe(false);
    expect(signals.some((call) => call.pid === 300)).toBe(false);
    expect(result.complete).toBe(true);
  });

  it("signals the process group when the recorded leader is alive with the same start time", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const terminated = new Set<number>();
    const rows = () => [
      ...(terminated.has(100) ? [] : [entry(100, 1, 5_000, 100, 100)]),
      ...(terminated.has(101) ? [] : [entry(101, 100, 6_000, 100, 100)]),
    ];
    const result = await shutdownProcessTree(
      {
        pid: 100,
        graceMs: 20,
        hardBoundMs: 120,
        rootStartedAtMs: 5_000,
        rootPgid: 100,
        ownedProcesses: [rootMemory],
      },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => rows(),
        signal: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === -100 && signal === "SIGTERM") {
            terminated.add(100);
            terminated.add(101);
          }
        },
      },
    );

    expect(signals).toEqual([{ pid: -100, signal: "SIGTERM" }]);
    expect(result.complete).toBe(true);
  });

  it("signals the leaderless group when every current member is attributed with a matching start time", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const terminated = new Set<number>();
    const memberMemory = { pid: 101, startTimeMs: 6_000, pgid: 100, sessionId: 100 };
    const rows = () => [
      ...(terminated.has(101) ? [] : [entry(101, 1, 6_000, 100, 100)]),
    ];
    const result = await shutdownProcessTree(
      {
        pid: 100,
        graceMs: 20,
        hardBoundMs: 120,
        rootStartedAtMs: 5_000,
        rootPgid: 100,
        ownedProcesses: [rootMemory, memberMemory],
      },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => rows(),
        signal: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === -100 && signal === "SIGTERM") terminated.add(101);
        },
      },
    );

    expect(signals).toEqual([{ pid: -100, signal: "SIGTERM" }]);
    expect(result.complete).toBe(true);
  });

  it("falls back to attributed per-pid signals when a leaderless group is mixed", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const terminated = new Set<number>();
    const memberMemory = { pid: 101, startTimeMs: 6_000, pgid: 100, sessionId: 100 };
    const rows = () => [
      ...(terminated.has(101) ? [] : [entry(101, 1, 6_000, 100, 100)]),
      entry(300, 1, 50_000, 100, 100),
      ...(terminated.has(102) ? [] : [entry(102, 1, 7_000, 102, 102)]),
    ];
    const result = await shutdownProcessTree(
      {
        pid: 100,
        graceMs: 20,
        hardBoundMs: 120,
        rootStartedAtMs: 5_000,
        rootPgid: 100,
        ownedProcesses: [rootMemory, memberMemory, daemonMemory],
      },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => rows(),
        signal: (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === "SIGTERM" && (pid === 101 || pid === 102)) terminated.add(pid);
        },
      },
    );

    expect(signals).toContainEqual({ pid: 101, signal: "SIGTERM" });
    expect(signals).toContainEqual({ pid: 102, signal: "SIGTERM" });
    expect(signals.some((call) => call.pid === -100)).toBe(false);
    expect(signals.some((call) => call.pid === 300)).toBe(false);
    expect(result.complete).toBe(true);
  });

});
