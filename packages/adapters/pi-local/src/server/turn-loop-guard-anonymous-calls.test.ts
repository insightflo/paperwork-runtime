import { describe, expect, it } from "vitest";
import { PiTurnLoopGuard, resolvePiPerCallTimeFuseConfig } from "./turn-loop-guard.js";

const line = (event: Record<string, unknown>) => JSON.stringify(event);

type TimerCallback = () => void;

class FakeClock {
  private nowMs = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { at: number; callback: TimerCallback }>();
  now(): number { return this.nowMs; }
  setTimeout(callback: TimerCallback, ms: number): number {
    const handle = this.nextHandle++;
    this.timers.set(handle, { at: this.nowMs + ms, callback });
    return handle;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(Number(handle)); }
  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      let earliest: { at: number; callback: TimerCallback } | null = null;
      let earliestHandle = 0;
      for (const [handle, timer] of this.timers) {
        if (timer.at <= target && (!earliest || timer.at < earliest.at)) {
          earliest = timer;
          earliestHandle = handle;
        }
      }
      if (!earliest) break;
      this.timers.delete(earliestHandle);
      this.nowMs = earliest.at;
      earliest.callback();
    }
    this.nowMs = target;
  }
}

describe("PiTurnLoopGuard anonymous overlapping tool calls", () => {
  it("does not let one missing-ID completion disarm a hung missing-ID sibling", () => {
    const clock = new FakeClock();
    const aborts: Array<{ errorCode: string; toolName?: string }> = [];
    const guard = new PiTurnLoopGuard({
      maxTurns: 60,
      timeFuse: { ...resolvePiPerCallTimeFuseConfig({ perCallTimeFuse: { defaultBudgetMs: 100 } }), clock },
    });
    guard.beginAttempt("anonymous-calls", (abort) => aborts.push(abort));

    guard.observeLine(line({ type: "tool_execution_start", toolName: "bash", args: { command: "first" } }));
    clock.advance(10);
    guard.observeLine(line({ type: "tool_execution_start", toolName: "bash", args: { command: "second" } }));
    clock.advance(40);
    guard.observeLine(line({ type: "tool_execution_end", toolName: "bash", result: "one finished", isError: false }));
    clock.advance(50);
    expect(aborts).toHaveLength(0);
    clock.advance(10);
    expect(aborts).toHaveLength(1);
    expect(aborts[0]?.toolName).toBe("bash");
    guard.endAttempt();
  });
});
