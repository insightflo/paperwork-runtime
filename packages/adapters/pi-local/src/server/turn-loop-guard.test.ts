import { describe, expect, it } from "vitest";
import {
  DEFAULT_PI_PER_CALL_TIME_FUSE_BUDGET_MS,
  PiTurnLoopGuard,
  PI_NO_PROGRESS_LOOP_ERROR_CODE,
  PI_PER_CALL_TIME_FUSE_ERROR_CODE,
  PI_TURN_BUDGET_EXCEEDED_ERROR_CODE,
  resolvePiPerCallTimeFuseConfig,
} from "./turn-loop-guard.js";

const line = (event: Record<string, unknown>) => JSON.stringify(event);

function toolStart(toolCallId: string, toolName: string, args: Record<string, unknown>) {
  return line({ type: "tool_execution_start", toolCallId, toolName, args });
}

function toolEnd(toolCallId: string, result: unknown, isError: boolean) {
  return line({ type: "tool_execution_end", toolCallId, result, isError });
}

type TimerCallback = () => void;

class FakeMonotonicClock {
  private nowMs = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { at: number; callback: TimerCallback }>();

  now(): number {
    return this.nowMs;
  }

  setTimeout(callback: TimerCallback, ms: number): number {
    const handle = this.nextHandle++;
    this.timers.set(handle, { at: this.nowMs + ms, callback });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(Number(handle));
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      let earliestHandle = 0;
      let earliest: { at: number; callback: TimerCallback } | null = null;
      for (const [handle, timer] of this.timers) {
        if (timer.at > target) continue;
        if (!earliest || timer.at < earliest.at) {
          earliestHandle = handle;
          earliest = timer;
        }
      }
      if (!earliest) break;
      this.timers.delete(earliestHandle);
      this.nowMs = earliest.at;
      earliest.callback();
    }
    this.nowMs = target;
  }

  activeCount(): number {
    return this.timers.size;
  }
}

type RecordedAbort = { errorCode: string; message: string; toolName?: string };

function timeFuseGuard(config: Record<string, unknown>, clock: FakeMonotonicClock, aborts: RecordedAbort[]) {
  const guard = new PiTurnLoopGuard({
    maxTurns: 60,
    timeFuse: { ...resolvePiPerCallTimeFuseConfig(config), clock },
  });
  guard.beginAttempt("attempt-1", (abort) => aborts.push(abort));
  return guard;
}

describe("PiTurnLoopGuard", () => {
  it("sends the 80 percent wrap-up steer once before the hard safety fuse", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    for (let turn = 1; turn <= 47; turn += 1) {
      expect(guard.observeLine(line({ type: "turn_start" }))).toBeNull();
    }

    const steer = guard.observeLine(line({ type: "turn_start" }));
    expect(steer).toMatchObject({ type: "steer" });
    if (steer?.type !== "steer") throw new Error("expected steer");
    expect(steer.message).toContain("Turn 48 of the 60-turn safety budget");
    expect(steer.message).toContain("Persist intermediate artifacts and progress now");
    expect(steer.message).toContain("non-fatal wrap-up steer");

    expect(guard.observeLine(line({ type: "turn_start" }))).toBeNull();
    for (let turn = 50; turn <= 60; turn += 1) {
      expect(guard.observeLine(line({ type: "turn_start" }))).toBeNull();
    }
  });

  it("aborts with turn_budget_exceeded only after the generous fuse is exceeded", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    for (let turn = 1; turn <= 60; turn += 1) {
      guard.observeLine(line({ type: "turn_start" }));
    }
    const action = guard.observeLine(line({ type: "turn_start" }));
    expect(action).toMatchObject({
      type: "abort",
      abort: { errorCode: PI_TURN_BUDGET_EXCEEDED_ERROR_CODE },
    });
    if (action?.type !== "abort") throw new Error("expected abort");
    expect(action.abort.message).toBe("Pi reached the Paperwork turn budget of 60 turns and was aborted");
  });

  it("aborts after four consecutive identical failing tool calls", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    let action: ReturnType<PiTurnLoopGuard["observeLine"]> = null;
    for (let index = 1; index <= 4; index += 1) {
      expect(guard.observeLine(toolStart(`call-${index}`, "bash", { command: "cat missing.txt" }))).toBeNull();
      action = guard.observeLine(toolEnd(`call-${index}`, "cat: missing.txt: No such file or directory", true));
      if (index < 4) expect(action).toBeNull();
    }
    expect(action).toMatchObject({
      type: "abort",
      abort: { errorCode: PI_NO_PROGRESS_LOOP_ERROR_CODE, toolName: "bash" },
    });
    if (action?.type !== "abort") throw new Error("expected loop abort");
    expect(action.abort.message).toContain('tool "bash"');
    expect(action.abort.message).toContain("4 consecutive times");
  });

  it("does not abort diverse tool progress", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    const sequence = [
      ["call-1", "bash", { command: "cat missing.txt" }, "missing", true],
      ["call-2", "read", { path: "a.ts" }, "export const a = 1", false],
      ["call-3", "bash", { command: "cat other.txt" }, "other missing", true],
      ["call-4", "grep", { pattern: "needle" }, "src/a.ts:1", false],
      ["call-5", "bash", { command: "cat missing.txt" }, "missing", true],
    ] as const;
    for (const [id, toolName, args, result, isError] of sequence) {
      expect(guard.observeLine(toolStart(id, toolName, args))).toBeNull();
      expect(guard.observeLine(toolEnd(id, result, isError))).toBeNull();
    }
  });

  it("detects four consecutive identical tool-error turns even when two errors alternate", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    let action: ReturnType<PiTurnLoopGuard["observeLine"]> = null;
    for (let turn = 1; turn <= 4; turn += 1) {
      expect(guard.observeLine(line({ type: "turn_start" }))).toBeNull();
      for (const toolName of ["bash", "read"]) {
        const id = `turn-${turn}-${toolName}`;
        expect(guard.observeLine(toolStart(id, toolName, { target: "same" }))).toBeNull();
        expect(guard.observeLine(toolEnd(id, `${toolName} failed`, true))).toBeNull();
      }
      action = guard.observeLine(line({ type: "turn_end" }));
      if (turn < 4) expect(action).toBeNull();
    }
    expect(action).toMatchObject({
      type: "abort",
      abort: { errorCode: PI_NO_PROGRESS_LOOP_ERROR_CODE, toolName: "bash" },
    });
  });

  it("does not count uncapped zero maxTurns as a budget failure", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 0 });
    for (let turn = 1; turn <= 100; turn += 1) {
      expect(guard.observeLine(line({ type: "turn_start" }))).toBeNull();
    }
  });

  it("resolves the explicit default and operator-configured trusted profiles", () => {
    expect(resolvePiPerCallTimeFuseConfig({}).defaultBudgetMs).toBe(DEFAULT_PI_PER_CALL_TIME_FUSE_BUDGET_MS);
    expect(resolvePiPerCallTimeFuseConfig({ perCallTimeFuse: { defaultBudgetMs: 0 } }).defaultBudgetMs)
      .toBe(DEFAULT_PI_PER_CALL_TIME_FUSE_BUDGET_MS);
    const resolved = resolvePiPerCallTimeFuseConfig({
      perCallTimeFuse: {
        defaultBudgetMs: 120_000,
        profile: "long",
        profiles: { long: 900_000, zero: 0 },
        toolProfiles: { build: "long", export: "long", bash: "missing" },
      },
    });
    expect(resolved).toMatchObject({
      defaultBudgetMs: 120_000,
      profileBudgetMs: 900_000,
      toolBudgetsMs: { build: 900_000, export: 900_000 },
    });
  });

  it("aborts a silent hung tool call exactly once at the per-call fuse", () => {
    const clock = new FakeMonotonicClock();
    const aborts: RecordedAbort[] = [];
    const guard = timeFuseGuard({ perCallTimeFuse: { defaultBudgetMs: 100 } }, clock, aborts);
    expect(guard.observeLine(toolStart("call-hung", "bash", { command: "sleep 999" }))).toBeNull();
    clock.advance(99);
    expect(aborts).toHaveLength(0);
    clock.advance(1);
    expect(aborts).toHaveLength(1);
    expect(aborts[0]).toMatchObject({ errorCode: PI_PER_CALL_TIME_FUSE_ERROR_CODE, toolName: "bash" });
    expect(aborts[0]!.message).toContain("per-call time fuse");
    expect(aborts[0]!.message).not.toContain("sleep 999");
    clock.advance(1_000);
    expect(aborts).toHaveLength(1);
  });

  it("lets a ten-minute trusted build finish under a fake clock", () => {
    const clock = new FakeMonotonicClock();
    const aborts: RecordedAbort[] = [];
    const guard = timeFuseGuard({
      perCallTimeFuse: {
        defaultBudgetMs: 1_000,
        profiles: { long: 900_000 },
        toolProfiles: { build: "long" },
      },
    }, clock, aborts);
    expect(guard.observeLine(toolStart("build-1", "build", { target: "workspace" }))).toBeNull();
    clock.advance(600_000);
    expect(aborts).toHaveLength(0);
    expect(guard.observeLine(toolEnd("build-1", "build complete", false))).toBeNull();
    clock.advance(900_000);
    expect(aborts).toHaveLength(0);
  });

  it("tracks overlapping call ids independently", () => {
    const clock = new FakeMonotonicClock();
    const aborts: RecordedAbort[] = [];
    const guard = timeFuseGuard({ perCallTimeFuse: { defaultBudgetMs: 100 } }, clock, aborts);
    guard.observeLine(toolStart("alpha", "read", { path: "a" }));
    guard.observeLine(toolStart("beta", "write", { path: "b" }));
    clock.advance(50);
    expect(guard.observeLine(toolEnd("alpha", "done", false))).toBeNull();
    clock.advance(50);
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.toolName).toBe("write");
  });

  it("does not restart the monotonic fuse when a start event is repeated", () => {
    const clock = new FakeMonotonicClock();
    const aborts: RecordedAbort[] = [];
    const guard = timeFuseGuard({ perCallTimeFuse: { defaultBudgetMs: 120 } }, clock, aborts);
    guard.observeLine(toolStart("repeat-start", "bash", { command: "build" }));
    clock.advance(80);
    guard.observeLine(toolStart("repeat-start", "bash", { command: "build" }));
    clock.advance(50);
    expect(aborts).toHaveLength(1);
  });

  it("cancels the fuse when completion wins the race with expiry", () => {
    const clock = new FakeMonotonicClock();
    const aborts: RecordedAbort[] = [];
    const guard = timeFuseGuard({ perCallTimeFuse: { defaultBudgetMs: 100 } }, clock, aborts);
    guard.observeLine(toolStart("race", "bash", { command: "make" }));
    clock.advance(99);
    guard.observeLine(toolEnd("race", "done", false));
    clock.advance(1_000);
    expect(aborts).toHaveLength(0);
    expect(clock.activeCount()).toBe(0);
  });

  it("does not treat changing poll output as a loop", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    for (let index = 1; index <= 6; index += 1) {
      const id = `poll-${index}`;
      expect(guard.observeLine(toolStart(id, "read", { path: "status.json" }))).toBeNull();
      expect(guard.observeLine(toolEnd(id, `processed ${index}`, false))).toBeNull();
    }
  });

  it("cancels timers on attempt exit and leaves no stale timer for a restarted attempt", () => {
    const clock = new FakeMonotonicClock();
    const aborts: RecordedAbort[] = [];
    const guard = timeFuseGuard({ perCallTimeFuse: { defaultBudgetMs: 100 } }, clock, aborts);
    guard.observeLine(toolStart("same-call", "bash", { command: "sleep 10" }));
    expect(clock.activeCount()).toBe(1);
    guard.endAttempt();
    expect(clock.activeCount()).toBe(0);
    clock.advance(1_000);
    expect(aborts).toHaveLength(0);
    guard.beginAttempt("attempt-2", (abort) => aborts.push(abort));
    guard.observeLine(toolStart("same-call", "bash", { command: "sleep 10" }));
    clock.advance(100);
    expect(aborts).toHaveLength(1);
    guard.endAttempt();
    expect(clock.activeCount()).toBe(0);
  });
});
