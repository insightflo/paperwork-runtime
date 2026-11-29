import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_BATCH_CHARS,
  DEFAULT_MAX_BATCH_ITEMS,
  packItemsIntoPromptBatches,
  type PromptPackItem,
} from "../services/batch-prompt-packer.js";

function item(id: string, chars: number): PromptPackItem {
  return { id, text: "x".repeat(chars) };
}

describe("packItemsIntoPromptBatches", () => {
  it("returns an empty array for empty input", () => {
    expect(packItemsIntoPromptBatches([])).toEqual([]);
  });

  it("packs items into a single batch when they fit within both limits", () => {
    expect(
      packItemsIntoPromptBatches(
        [item("alpha", 3), item("beta", 4), item("gamma", 2)],
        { maxBatchChars: 20, maxBatchItems: 3 },
      ),
    ).toEqual([
      {
        itemIds: ["alpha", "beta", "gamma"],
        totalChars: 9,
        oversizedSingleItem: false,
      },
    ]);
  });

  it("uses the default limits when options are omitted", () => {
    expect(DEFAULT_MAX_BATCH_CHARS).toBe(10_000);
    expect(DEFAULT_MAX_BATCH_ITEMS).toBe(8);

    const batches = packItemsIntoPromptBatches(
      Array.from({ length: DEFAULT_MAX_BATCH_ITEMS }, (_, index) => item(`item-${index}`, 1)),
    );

    expect(batches).toHaveLength(1);
    expect(batches[0]?.itemIds).toHaveLength(DEFAULT_MAX_BATCH_ITEMS);
  });

  it("splits batches when the next item would exceed maxBatchChars", () => {
    expect(
      packItemsIntoPromptBatches(
        [item("first", 5), item("second", 5), item("third", 1)],
        { maxBatchChars: 10, maxBatchItems: 10 },
      ),
    ).toEqual([
      {
        itemIds: ["first", "second"],
        totalChars: 10,
        oversizedSingleItem: false,
      },
      {
        itemIds: ["third"],
        totalChars: 1,
        oversizedSingleItem: false,
      },
    ]);
  });

  it("splits batches when the next item would exceed maxBatchItems", () => {
    expect(
      packItemsIntoPromptBatches(
        [item("one", 1), item("two", 1), item("three", 1), item("four", 1), item("five", 1)],
        { maxBatchChars: 100, maxBatchItems: 2 },
      ),
    ).toEqual([
      { itemIds: ["one", "two"], totalChars: 2, oversizedSingleItem: false },
      { itemIds: ["three", "four"], totalChars: 2, oversizedSingleItem: false },
      { itemIds: ["five"], totalChars: 1, oversizedSingleItem: false },
    ]);
  });

  it("places an oversized item alone without dropping surrounding items", () => {
    expect(
      packItemsIntoPromptBatches(
        [item("before", 3), item("too-large", 6), item("after", 2)],
        { maxBatchChars: 5, maxBatchItems: 10 },
      ),
    ).toEqual([
      { itemIds: ["before"], totalChars: 3, oversizedSingleItem: false },
      { itemIds: ["too-large"], totalChars: 6, oversizedSingleItem: true },
      { itemIds: ["after"], totalChars: 2, oversizedSingleItem: false },
    ]);
  });

  it("preserves the original item order across batch boundaries", () => {
    const items = [
      item("a", 4),
      item("b", 4),
      item("c", 4),
      item("d", 4),
      item("e", 4),
    ];

    const batches = packItemsIntoPromptBatches(items, { maxBatchChars: 8, maxBatchItems: 8 });

    expect(batches.flatMap((batch) => batch.itemIds)).toEqual(items.map((entry) => entry.id));
    expect(batches.map((batch) => batch.itemIds)).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e"],
    ]);
  });
});
