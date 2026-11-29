import { describe, expect, it } from "vitest";
import { mergePromptSlots } from "../services/prompt-slot-merger.js";

describe("mergePromptSlots", () => {
  it("returns an empty result for empty input", () => {
    expect(mergePromptSlots([])).toEqual({
      slots: [],
      rendered: "",
      totalChars: 0,
    });
  });

  it("filters blank slots and blank contents after trimming", () => {
    expect(mergePromptSlots([
      { slot: "   ", content: "ignored content", priority: 10 },
      { slot: "role", content: "   ", priority: 10 },
      { slot: "  role  ", content: "  concise answer  ", priority: 1 },
    ])).toEqual({
      slots: [
        { slot: "role", content: "concise answer", sourceCount: 1 },
      ],
      rendered: "[role]\nconcise answer",
      totalChars: "[role]\nconcise answer".length,
    });
  });

  it("orders entries by descending priority and preserves input order for ties", () => {
    const result = mergePromptSlots([
      { slot: "role", content: "low", priority: 1 },
      { slot: "role", content: "first high", priority: 10 },
      { slot: "role", content: "middle", priority: 5 },
      { slot: "role", content: "second high", priority: 10 },
    ]);

    expect(result.slots).toEqual([
      {
        slot: "role",
        content: "first high\nsecond high\nmiddle\nlow",
        sourceCount: 4,
      },
    ]);
  });

  it("deduplicates trimmed contents within a slot", () => {
    const result = mergePromptSlots([
      { slot: "context", content: " shared fact ", priority: 10 },
      { slot: "context", content: "unique fact", priority: 8 },
      { slot: "context", content: "shared fact", priority: 5 },
    ]);

    expect(result.slots).toEqual([
      {
        slot: "context",
        content: "shared fact\nunique fact",
        sourceCount: 2,
      },
    ]);
  });

  it("uses only the highest-priority entry when it has override true", () => {
    const result = mergePromptSlots([
      { slot: "instruction", content: "fallback instruction", priority: 1 },
      { slot: "instruction", content: " exclusive instruction ", priority: 10, override: true },
      { slot: "instruction", content: "other instruction", priority: 5 },
    ]);

    expect(result.slots).toEqual([
      {
        slot: "instruction",
        content: "exclusive instruction",
        sourceCount: 1,
      },
    ]);
    expect(result.rendered).toBe("[instruction]\nexclusive instruction");
  });

  it("does not let a lower-priority override replace the highest-priority merge", () => {
    const result = mergePromptSlots([
      { slot: "instruction", content: "highest", priority: 10 },
      { slot: "instruction", content: "lower override", priority: 5, override: true },
    ]);

    expect(result.slots).toEqual([
      {
        slot: "instruction",
        content: "highest\nlower override",
        sourceCount: 2,
      },
    ]);
  });

  it("renders slots in first-seen order with a custom separator", () => {
    const rendered = "[beta]\nbeta content\n--slot--\n[alpha]\nalpha content";
    const result = mergePromptSlots([
      { slot: "beta", content: "beta content", priority: 1 },
      { slot: "alpha", content: "alpha content", priority: 1 },
    ], "\n--slot--\n");

    expect(result.slots.map((slot) => slot.slot)).toEqual(["beta", "alpha"]);
    expect(result.rendered).toBe(rendered);
    expect(result.totalChars).toBe(rendered.length);
  });
});
