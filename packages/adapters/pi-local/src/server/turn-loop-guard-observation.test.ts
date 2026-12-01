import { describe, expect, it } from "vitest";
import { PiTurnLoopGuard, PI_NO_PROGRESS_LOOP_ERROR_CODE } from "./turn-loop-guard.js";

const line = (event: Record<string, unknown>) => JSON.stringify(event);

function start(id: string, toolName: string, args: Record<string, unknown>) {
  return line({ type: "tool_execution_start", toolCallId: id, toolName, args });
}

function end(id: string, result: unknown, isError = false) {
  return line({ type: "tool_execution_end", toolCallId: id, result, isError });
}

function observeCall(guard: PiTurnLoopGuard, id: string, toolName: string, args: Record<string, unknown>, result: unknown) {
  const startAction = guard.observeLine(start(id, toolName, args));
  expect(startAction).toBeNull();
  return guard.observeLine(end(id, result));
}

describe("PiTurnLoopGuard successful observation repetition", () => {
  it("aborts repeated identical safe observations with canonical args and unchanged structured output", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    let action: ReturnType<PiTurnLoopGuard["observeLine"]> = null;
    for (let index = 1; index <= 4; index += 1) {
      const args = index % 2 === 0
        ? { recursive: true, path: "status.json" }
        : { path: "status.json", recursive: true };
      action = observeCall(guard, `read-${index}`, "read", args, { content: "waiting", bytes: 7 });
      if (index < 4) expect(action).toBeNull();
    }
    expect(action).toMatchObject({
      type: "abort",
      abort: { errorCode: PI_NO_PROGRESS_LOOP_ERROR_CODE, toolName: "read" },
    });
    if (action?.type !== "abort") throw new Error("expected observation loop abort");
    expect(action.abort.message).not.toContain("status.json");
    expect(action.abort.message).not.toContain("waiting");
  });

  it("does not abort when the structured observation output changes", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    for (let index = 1; index <= 6; index += 1) {
      expect(observeCall(guard, `read-${index}`, "read", { path: "status.json" }, { content: `processed ${index}` })).toBeNull();
    }
  });

  it("never applies the successful-repeat loop to side-effecting tools", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    for (let index = 1; index <= 6; index += 1) {
      expect(observeCall(guard, `write-${index}`, "write", { path: "out.txt", content: "same" }, { written: true })).toBeNull();
    }
  });

  it("resets the repetition count when diverse real progress intervenes", () => {
    const guard = new PiTurnLoopGuard({ maxTurns: 60 });
    for (let index = 1; index <= 3; index += 1) {
      expect(observeCall(guard, `before-${index}`, "read", { path: "status.json" }, { content: "waiting" })).toBeNull();
    }
    expect(observeCall(guard, "progress", "edit", { path: "src/a.ts" }, { applied: true })).toBeNull();
    for (let index = 1; index <= 3; index += 1) {
      expect(observeCall(guard, `after-${index}`, "read", { path: "status.json" }, { content: "waiting" })).toBeNull();
    }
  });
});
