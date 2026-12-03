import { describe, expect, it } from "vitest";
import { shutdownProcessTree, type ProcessTableEntry } from "@paperclipai/adapter-utils/process-tree-shutdown";

type SignalCall = { pid: number; signal: string };

function entry(pid: number, ppid: number, startTimeMs: number, pgid = 100): ProcessTableEntry {
  return { pid, ppid, startTimeMs, pgid };
}

function fakeClock(start = 10_000) {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => { now += ms; },
  };
}

describe("shutdownProcessTree ownership safety", () => {
  it("re-resolves descendants before SIGKILL and never kills a recycled root PID", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const killed = new Set<number>();
    let lookups = 0;
    const rows = () => {
      lookups += 1;
      if (lookups === 1) return [entry(100, 1, 5_000), entry(101, 100, 6_000)];
      return [
        entry(100, 1, 99_000),
        ...(killed.has(101) ? [] : [entry(101, 100, 6_000)]),
        ...(killed.has(102) ? [] : [entry(102, 101, 7_000)]),
      ];
    };
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 40, hardBoundMs: 200, rootStartedAtMs: 5_000 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => rows(),
        signal: (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === "SIGKILL") killed.add(pid);
        },
      },
    );

    expect(result.errors).toEqual([]);
    expect(signals.filter((call) => call.signal === "SIGTERM").map((call) => call.pid)).toEqual([101, 100, 102]);
    expect(signals.filter((call) => call.signal === "SIGKILL").map((call) => call.pid)).toEqual([101, 102]);
    expect(signals.some((call) => call.signal === "SIGKILL" && call.pid === 100)).toBe(false);
  });

  it("refuses numeric process-tree signals when ownership metadata is unavailable", async () => {
    const signals: SignalCall[] = [];
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 10, hardBoundMs: 80 },
      {
        platform: "linux",
        listProcesses: async () => [entry(100, 1, 5_000)],
        signal: (pid, signal) => { signals.push({ pid, signal }); },
      },
    );

    expect(result.errors.join("\n")).toContain("ownership metadata unavailable");
    expect(signals).toEqual([]);
  });

  it("surfaces process-table lookup errors and refuses unverified SIGKILLs", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    let lookups = 0;
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 20, hardBoundMs: 100, rootStartedAtMs: 5_000 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => {
          lookups += 1;
          if (lookups === 1) return [entry(100, 1, 5_000), entry(101, 100, 6_000)];
          throw new Error("ps failed");
        },
        signal: (pid, signal) => { signals.push({ pid, signal }); },
      },
    );

    expect(result.errors.join("\n")).toContain("ps failed");
    expect(signals.filter((call) => call.signal === "SIGKILL")).toEqual([]);
  });

  it("surfaces signal errors without hiding them", async () => {
    const clock = fakeClock();
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 10, hardBoundMs: 80, rootStartedAtMs: 5_000 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => [entry(100, 1, 5_000)],
        signal: () => { throw new Error("EPERM"); },
      },
    );

    expect(result.errors.join("\n")).toContain("EPERM");
  });

  it("finishes inside the configured hard bound even when process-table lookups are slow", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 80, hardBoundMs: 120, rootStartedAtMs: 5_000 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => {
          await clock.sleep(100);
          return [entry(100, 1, 5_000), entry(101, 100, 6_000)];
        },
        signal: (pid, signal) => { signals.push({ pid, signal }); },
      },
    );

    expect(result.elapsedMs).toBeLessThanOrEqual(120);
    expect(signals.filter((call) => call.signal === "SIGKILL")).toEqual([]);
  });

  it("surfaces taskkill errors on Windows without falling back to unverified numeric kills", async () => {
    const signals: SignalCall[] = [];
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 10, hardBoundMs: 80, rootStartedAtMs: 5_000 },
      {
        platform: "win32",
        taskkill: async () => new Error("taskkill failed"),
        signal: (pid, signal) => { signals.push({ pid, signal }); },
      },
    );

    expect(result.errors.join("\n")).toContain("taskkill failed");
    expect(signals).toEqual([]);
  });

  it("follows reparented descendants through the owned process group instead of parentage alone", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    const terminated = new Set<number>();
    const rows = () => [
      ...(terminated.has(100) ? [] : [entry(100, 1, 5_000, 100)]),
      ...(terminated.has(101) ? [] : [entry(101, 1, 6_000, 100)]),
      entry(200, 1, 6_500, 200),
    ];
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 20, hardBoundMs: 120, rootStartedAtMs: 5_000, rootPgid: 100 },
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
          } else if (signal === "SIGTERM") {
            terminated.add(pid);
          }
        },
      },
    );

    expect(result.errors).toEqual([]);
    expect(signals.filter((call) => call.signal === "SIGTERM").map((call) => call.pid)).toEqual([-100]);
    expect(signals.some((call) => call.pid === 200)).toBe(false);
  });

  it("does not SIGKILL when the pre-kill lookup finishes after the hard bound", async () => {
    const clock = fakeClock();
    const signals: SignalCall[] = [];
    let lookups = 0;
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 40, hardBoundMs: 100, rootStartedAtMs: 5_000 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => {
          lookups += 1;
          if (lookups === 2) await new Promise((resolve) => setTimeout(resolve, 70));
          return [entry(100, 1, 5_000), entry(101, 100, 6_000)];
        },
        signal: (pid, signal) => { signals.push({ pid, signal }); },
      },
    );

    expect(result.elapsedMs).toBeLessThanOrEqual(100);
    expect(result.errors.join("\n")).toContain("hard bound");
    expect(signals.filter((call) => call.signal === "SIGKILL")).toEqual([]);
  });

  it("stays bounded and surfaces an error when a verified child cannot be killed", async () => {
    const clock = fakeClock();
    const result = await shutdownProcessTree(
      { pid: 100, graceMs: 20, hardBoundMs: 80, rootStartedAtMs: 5_000 },
      {
        platform: "linux",
        now: clock.now,
        sleep: clock.sleep,
        listProcesses: async () => [entry(100, 1, 5_000), entry(101, 100, 6_000)],
        signal: () => { throw new Error("simulated unkillable child"); },
      },
    );

    expect(result.elapsedMs).toBeLessThanOrEqual(80);
    expect(result.errors.join("\n")).toContain("simulated unkillable child");
  });

});
