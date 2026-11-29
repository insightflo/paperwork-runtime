import { describe, expect, it } from "vitest";
import {
  dedupPromptWindowItems,
  type PromptWindowItem,
} from "../services/prompt-dedup-window.js";

function item(id: string, text: string): PromptWindowItem {
  return { id, text };
}

describe("dedupPromptWindowItems", () => {
  it("returns an empty result for empty input", () => {
    expect(dedupPromptWindowItems([])).toEqual({
      kept: [],
      droppedIds: [],
      savedChars: 0,
    });
  });

  it("keeps every item in input order when there are no duplicates", () => {
    const items = [
      item("first", "alpha"),
      item("second", "beta"),
      item("third", "gamma"),
    ];

    const result = dedupPromptWindowItems(items);

    expect(result.kept).toEqual(items);
    expect(result.droppedIds).toEqual([]);
    expect(result.savedChars).toBe(0);
  });

  it("keeps the latest duplicate while dropping earlier duplicates in original order", () => {
    const items = [
      item("alpha-first", "alpha"),
      item("beta-first", "beta"),
      item("alpha-last", "alpha"),
      item("gamma-only", "gamma"),
      item("beta-last", "beta"),
    ];

    const result = dedupPromptWindowItems(items);

    expect(result.kept.map((keptItem) => keptItem.id)).toEqual([
      "alpha-last",
      "gamma-only",
      "beta-last",
    ]);
    expect(result.droppedIds).toEqual(["alpha-first", "beta-first"]);
    expect(result.savedChars).toBe(9);
  });

  it("normalizes whitespace by default when detecting duplicates", () => {
    const items = [
      item("first", "alpha   beta\n\ngamma"),
      item("middle", "independent"),
      item("last", " alpha beta gamma "),
    ];

    const result = dedupPromptWindowItems(items);

    expect(result.kept.map((keptItem) => keptItem.id)).toEqual(["middle", "last"]);
    expect(result.droppedIds).toEqual(["first"]);
  });

  it("keeps whitespace-distinct texts when normalization is disabled", () => {
    const items = [
      item("first", "alpha   beta\n\ngamma"),
      item("last", " alpha beta gamma "),
    ];

    const result = dedupPromptWindowItems(items, false);

    expect(result.kept.map((keptItem) => keptItem.id)).toEqual(["first", "last"]);
    expect(result.droppedIds).toEqual([]);
    expect(result.savedChars).toBe(0);
  });

  it("sums original text lengths of dropped items in savedChars", () => {
    const items = [
      item("dropped-leading", "  alpha beta"),
      item("dropped-trailing", "alpha beta "),
      item("kept-latest", "alpha beta"),
      item("kept-independent", "independent"),
    ];

    const result = dedupPromptWindowItems(items);

    expect(result.droppedIds).toEqual(["dropped-leading", "dropped-trailing"]);
    expect(result.savedChars).toBe(23);
  });
});
