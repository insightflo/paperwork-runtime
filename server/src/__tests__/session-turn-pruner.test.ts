import { describe, expect, it } from "vitest";
import { pruneSessionTurns, type SessionTurn } from "../services/session-turn-pruner.js";

function turn(id: string, role: SessionTurn["role"], tokens: number, pinned?: boolean): SessionTurn {
  return pinned === undefined ? { id, role, tokens } : { id, role, tokens, pinned };
}

describe("pruneSessionTurns", () => {
  it("handles empty turns", () => {
    expect(pruneSessionTurns([], { maxTokens: 100 })).toEqual({
      kept: [],
      droppedIds: [],
      keptTokens: 0,
      droppedTokens: 0,
    });
  });

  it("keeps every turn in chronological order when all fit", () => {
    const turns = [
      turn("system", "system", 10),
      turn("user", "user", 20),
      turn("assistant", "assistant", 30),
    ];

    const result = pruneSessionTurns(turns, { maxTokens: 100 });

    expect(result.kept).toEqual(turns);
    expect(result.droppedIds).toEqual([]);
    expect(result.keptTokens).toBe(60);
    expect(result.droppedTokens).toBe(0);
  });

  it("preserves system and pinned turns even when their sum exceeds the budget", () => {
    const turns = [
      turn("system", "system", 80),
      turn("ordinary-user", "user", 20),
      turn("pinned-assistant", "assistant", 70, true),
      turn("ordinary-tool", "tool", 10),
    ];

    const result = pruneSessionTurns(turns, { maxTokens: 100 });

    expect(result.kept.map((keptTurn) => keptTurn.id)).toEqual([
      "system",
      "pinned-assistant",
    ]);
    expect(result.droppedIds).toEqual(["ordinary-user", "ordinary-tool"]);
    expect(result.keptTokens).toBe(150);
    expect(result.droppedTokens).toBe(30);
  });

  it("prioritizes the configured number of recent turns before older turns", () => {
    const turns = [
      turn("oldest", "user", 50),
      turn("older-small", "assistant", 20),
      turn("recent-older", "user", 10),
      turn("recent-newest", "assistant", 10),
    ];

    const result = pruneSessionTurns(turns, {
      maxTokens: 30,
      keepRecentTurns: 2,
    });

    expect(result.kept.map((keptTurn) => keptTurn.id)).toEqual([
      "recent-older",
      "recent-newest",
    ]);
    expect(result.droppedIds).toEqual(["oldest", "older-small"]);
    expect(result.keptTokens).toBe(20);
    expect(result.droppedTokens).toBe(70);
  });

  it("fills remaining budget with older turns newest-first while output stays chronological", () => {
    const turns = [
      turn("oldest-too-big", "user", 50),
      turn("older-small", "user", 20),
      turn("newer-old", "assistant", 30),
      turn("recent-older", "tool", 10),
      turn("recent-newest", "user", 10),
    ];

    const result = pruneSessionTurns(turns, {
      maxTokens: 50,
      keepRecentTurns: 2,
    });

    expect(result.kept.map((keptTurn) => keptTurn.id)).toEqual([
      "newer-old",
      "recent-older",
      "recent-newest",
    ]);
    expect(result.droppedIds).toEqual(["oldest-too-big", "older-small"]);
    expect(result.keptTokens).toBe(50);
    expect(result.droppedTokens).toBe(70);
  });

  it("sanitizes fractional token counts and budgets before computing accurate totals", () => {
    const result = pruneSessionTurns(
      [
        turn("too-large", "user", 6.8),
        turn("fits", "assistant", 4.2),
        turn("also-fits", "tool", 1),
      ],
      { maxTokens: 10.9 },
    );

    expect(result.kept).toEqual([
      turn("fits", "assistant", 4),
      turn("also-fits", "tool", 1),
    ]);
    expect(result.droppedIds).toEqual(["too-large"]);
    expect(result.keptTokens).toBe(5);
    expect(result.droppedTokens).toBe(6);
  });
});
