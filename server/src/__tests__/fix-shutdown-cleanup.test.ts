import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateChildProcessWithEscalation } from "@paperclipai/adapter-utils/child-process-termination";
import { runChildProcess } from "@paperclipai/adapter-utils/server-utils";

type FakeChild = ChildProcess & {
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

function fakeChild(pid = 12345) {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    pid,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  }) as unknown as FakeChild;
  const kill = vi.fn((_signal?: NodeJS.Signals) => {
    child.killed = true;
    return true;
  });
  child.kill = kill as FakeChild["kill"];
  return { child, kill };
}

describe("shutdown child-process cleanup", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("escalates to SIGKILL when SIGTERM was sent but the child did not exit", async () => {
    vi.useFakeTimers();
    const { child, kill } = fakeChild();
    const timer = terminateChildProcessWithEscalation(child, 2);

    expect(kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(child.killed).toBe(true);
    expect(timer?.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(1999);
    expect(kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  });

  it.each(["exitCode", "signalCode"] as const)("clears the escalation when the child closes early (%s)", async (field) => {
    vi.useFakeTimers();
    const { child, kill } = fakeChild();
    terminateChildProcessWithEscalation(child, 2);
    expect(vi.getTimerCount()).toBe(1);

    if (field === "exitCode") child.exitCode = 0;
    else child.signalCode = "SIGTERM";
    child.emit("close", child.exitCode, child.signalCode);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("does not stack duplicate escalation timers for the same child", () => {
    vi.useFakeTimers();
    const { child, kill } = fakeChild();
    const first = terminateChildProcessWithEscalation(child, 2);
    const second = terminateChildProcessWithEscalation(child, 2);

    expect(second).toBe(first);
    expect(vi.getTimerCount()).toBe(1);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("runChildProcess escalates a child that ignores SIGTERM", async () => {
    const result = await runChildProcess(
      "fix-shutdown-cleanup-sigkill",
      process.execPath,
      ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
      {
        cwd: process.cwd(),
        env: {},
        timeoutSec: 1,
        graceSec: 1,
        onLog: async () => {},
      },
    );

    expect(result.timedOut).toBe(true);
    expect(result.signal).toBe("SIGKILL");
  }, 5000);

  it("runChildProcess survives stdin EPIPE when the child exits before consuming input", async () => {
    const result = await runChildProcess(
      "fix-shutdown-cleanup-stdin-epipe",
      process.execPath,
      ["-e", "process.exit(0)"],
      {
        cwd: process.cwd(),
        env: {},
        timeoutSec: 5,
        graceSec: 1,
        stdin: "x".repeat(4 * 1024 * 1024),
        onLog: async () => {},
        onLogError: () => {},
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
  }, 5000);
});
