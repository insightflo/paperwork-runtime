import { describe, expect, it } from "vitest";
import {
  PiTurnLoopGuard,
  PI_NO_PROGRESS_LOOP_ERROR_CODE,
  PI_TURN_BUDGET_EXCEEDED_ERROR_CODE,
} from "./turn-loop-guard.js";

const line = (event: Record<string, unknown>) => JSON.stringify(event);

function toolStart(toolCallId: string, toolName: string, args: Record<string, unknown>) {
  return line({ type: "tool_execution_start", toolCallId, toolName, args });
}

function toolEnd(toolCallId: string, result: unknown, isError: boolean) {
  return line({ type: "tool_execution_end", toolCallId, result, isError });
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
});
