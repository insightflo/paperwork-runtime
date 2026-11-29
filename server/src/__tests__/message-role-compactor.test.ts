import { describe, expect, it } from "vitest";
import {
  compactConsecutiveRoleMessages,
  type CompactableMessage,
} from "../services/message-role-compactor.js";

function makeMessage(
  role: CompactableMessage["role"],
  content: string,
  name?: string,
): CompactableMessage {
  return name === undefined ? { role, content } : { role, content, name };
}

describe("compactConsecutiveRoleMessages", () => {
  it("returns an empty result for an empty list", () => {
    expect(compactConsecutiveRoleMessages([])).toEqual({
      messages: [],
      originalCount: 0,
      compactedCount: 0,
      mergedCount: 0,
      estimatedOverheadTokensSaved: 0,
    });
  });

  it("merges consecutive user and system messages with the default separator", () => {
    const result = compactConsecutiveRoleMessages([
      makeMessage("user", "first user"),
      makeMessage("user", "second user"),
      makeMessage("system", "first system"),
      makeMessage("system", "second system"),
      makeMessage("user", "later user"),
    ]);

    expect(result.messages).toEqual([
      makeMessage("user", "first user\n\nsecond user"),
      makeMessage("system", "first system\n\nsecond system"),
      makeMessage("user", "later user"),
    ]);
    expect(result.originalCount).toBe(5);
    expect(result.compactedCount).toBe(3);
    expect(result.mergedCount).toBe(2);
    expect(result.estimatedOverheadTokensSaved).toBe(8);
  });

  it("does not merge assistant or tool messages by default", () => {
    const result = compactConsecutiveRoleMessages([
      makeMessage("assistant", "first assistant"),
      makeMessage("assistant", "second assistant"),
      makeMessage("tool", "first tool", "lookup"),
      makeMessage("tool", "second tool", "lookup"),
    ]);

    expect(result.messages).toEqual([
      makeMessage("assistant", "first assistant"),
      makeMessage("assistant", "second assistant"),
      makeMessage("tool", "first tool", "lookup"),
      makeMessage("tool", "second tool", "lookup"),
    ]);
    expect(result.mergedCount).toBe(0);
    expect(result.estimatedOverheadTokensSaved).toBe(0);
  });

  it("does not merge messages when their names differ", () => {
    const result = compactConsecutiveRoleMessages([
      makeMessage("user", "from alpha", "alpha"),
      makeMessage("user", "from beta", "beta"),
      makeMessage("user", "anonymous one"),
      makeMessage("user", "anonymous two"),
    ]);

    expect(result.messages).toEqual([
      makeMessage("user", "from alpha", "alpha"),
      makeMessage("user", "from beta", "beta"),
      makeMessage("user", "anonymous one\n\nanonymous two"),
    ]);
    expect(result.mergedCount).toBe(1);
  });

  it("treats a missing name and an empty name as the same merge key", () => {
    const result = compactConsecutiveRoleMessages([
      makeMessage("system", "without name"),
      makeMessage("system", "with empty name", ""),
    ]);

    expect(result.messages).toEqual([
      makeMessage("system", "without name\n\nwith empty name"),
    ]);
    expect(result.mergedCount).toBe(1);
  });

  it("honors custom mergeRoles and separator", () => {
    const result = compactConsecutiveRoleMessages(
      [
        makeMessage("assistant", "assistant one"),
        makeMessage("assistant", "assistant two"),
        makeMessage("user", "user one"),
        makeMessage("user", "user two"),
      ],
      {
        mergeRoles: ["assistant"],
        separator: "\n---\n",
        perMessageOverheadTokens: 3,
      },
    );

    expect(result.messages).toEqual([
      makeMessage("assistant", "assistant one\n---\nassistant two"),
      makeMessage("user", "user one"),
      makeMessage("user", "user two"),
    ]);
    expect(result.mergedCount).toBe(1);
    expect(result.estimatedOverheadTokensSaved).toBe(3);
  });

  it("skips empty and whitespace-only content when joining messages", () => {
    const result = compactConsecutiveRoleMessages([
      makeMessage("user", "  \n\t  "),
      makeMessage("user", "actual content"),
      makeMessage("user", ""),
      makeMessage("user", "next content"),
    ]);

    expect(result.messages).toEqual([
      makeMessage("user", "actual content\n\nnext content"),
    ]);
    expect(result.mergedCount).toBe(3);
  });

  it("sanitizes negative and non-finite per-message overhead tokens to zero", () => {
    const inputs = [
      -2,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];

    for (const perMessageOverheadTokens of inputs) {
      const result = compactConsecutiveRoleMessages(
        [makeMessage("user", "one"), makeMessage("user", "two")],
        { perMessageOverheadTokens },
      );

      expect(result.mergedCount).toBe(1);
      expect(result.estimatedOverheadTokensSaved).toBe(0);
    }
  });

  it("keeps positive finite per-message overhead token estimates", () => {
    const result = compactConsecutiveRoleMessages(
      [makeMessage("user", "one"), makeMessage("user", "two")],
      { perMessageOverheadTokens: 2.5 },
    );

    expect(result.mergedCount).toBe(1);
    expect(result.estimatedOverheadTokensSaved).toBe(2.5);
  });
});
