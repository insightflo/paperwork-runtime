import { describe, expect, it } from "vitest";
import {
  coalesceWakeupEvents,
  type WakeupEvent,
} from "../services/wakeup-coalesce-window.js";

function wakeup(
  id: string,
  timestampMs: number,
  overrides: Partial<WakeupEvent> = {},
): WakeupEvent {
  return {
    id,
    agentId: "agent-1",
    issueId: "issue-1",
    reason: `reason-${id}`,
    timestampMs,
    ...overrides,
  };
}

describe("coalesceWakeupEvents", () => {
  it("coalesces a burst within the default window and keeps the newest event", () => {
    const result = coalesceWakeupEvents([
      wakeup("w3", 16_000, { reason: "third" }),
      wakeup("w1", 1_000, { reason: "first" }),
      wakeup("w2", 2_000, { reason: "second" }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.keep).toMatchObject({ id: "w3", reason: "third" });
    expect(result[0]?.droppedIds).toEqual(["w1", "w2"]);
    expect(result[0]?.mergedReasons).toEqual(["first", "second", "third"]);
  });

  it("starts a separate burst when an event is beyond the configured window", () => {
    const result = coalesceWakeupEvents(
      [
        wakeup("w1", 1_000, { reason: "first" }),
        wakeup("w2", 2_000, { reason: "second" }),
        wakeup("w3", 16_001, { reason: "third" }),
      ],
      15_000,
    );

    expect(result).toHaveLength(2);
    expect(result.map((batch) => batch.keep.id)).toEqual(["w2", "w3"]);
    expect(result[0]?.droppedIds).toEqual(["w1"]);
    expect(result[0]?.mergedReasons).toEqual(["first", "second"]);
    expect(result[1]?.droppedIds).toEqual([]);
    expect(result[1]?.mergedReasons).toEqual(["third"]);
  });

  it("keeps distinct agent and issue pairs isolated", () => {
    const result = coalesceWakeupEvents([
      wakeup("a1", 1_000, { agentId: "agent-a", issueId: "issue-1" }),
      wakeup("x1", 1_010, { agentId: "agent-a", issueId: "issue-2" }),
      wakeup("b1", 1_020, { agentId: "agent-b", issueId: "issue-1" }),
      wakeup("a2", 1_030, { agentId: "agent-a", issueId: "issue-1" }),
      wakeup("x2", 1_040, { agentId: "agent-a", issueId: "issue-2" }),
      wakeup("b2", 1_050, { agentId: "agent-b", issueId: "issue-1" }),
    ]);

    expect(result.map((batch) => [
      batch.keep.agentId,
      batch.keep.issueId,
      batch.keep.id,
      batch.droppedIds,
    ])).toEqual([
      ["agent-a", "issue-1", "a2", ["a1"]],
      ["agent-a", "issue-2", "x2", ["x1"]],
      ["agent-b", "issue-1", "b2", ["b1"]],
    ]);
  });

  it("never coalesces urgent events", () => {
    const result = coalesceWakeupEvents([
      wakeup("normal-1", 1_000, { reason: "normal-first" }),
      wakeup("urgent-1", 1_010, { reason: "urgent-first", urgent: true }),
      wakeup("normal-2", 1_020, { reason: "normal-second" }),
      wakeup("urgent-2", 1_030, { reason: "urgent-second", urgent: true }),
    ]);

    expect(result.map((batch) => [
      batch.keep.id,
      batch.droppedIds,
      batch.mergedReasons,
    ])).toEqual([
      ["urgent-1", [], ["urgent-first"]],
      ["normal-2", ["normal-1"], ["normal-first", "normal-second"]],
      ["urgent-2", [], ["urgent-second"]],
    ]);
  });

  it("deduplicates merged reasons in chronological order", () => {
    const result = coalesceWakeupEvents([
      wakeup("w3", 3_000, { reason: "repeated" }),
      wakeup("w1", 1_000, { reason: "repeated" }),
      wakeup("w2", 2_000, { reason: "unique" }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.keep.id).toBe("w3");
    expect(result[0]?.droppedIds).toEqual(["w1", "w2"]);
    expect(result[0]?.mergedReasons).toEqual(["repeated", "unique"]);
  });

  it("uses ascending id order to break newest-timestamp ties", () => {
    const result = coalesceWakeupEvents([
      wakeup("z-id", 5_000),
      wakeup("a-id", 5_000),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.keep.id).toBe("a-id");
    expect(result[0]?.droppedIds).toEqual(["z-id"]);
  });
});
