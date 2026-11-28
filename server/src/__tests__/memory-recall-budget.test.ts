import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_MEMORY_CHARS,
  DEFAULT_MAX_MEMORY_ITEMS,
  selectMemoriesWithinBudget,
  type RecalledMemoryItem,
} from "../services/memory-recall-budget.js";

function memory(item: Partial<RecalledMemoryItem> & Pick<RecalledMemoryItem, "id" | "text">): RecalledMemoryItem {
  return {
    ...item,
    score: item.score ?? 0,
  };
}

describe("selectMemoriesWithinBudget", () => {
  it("returns an empty result for empty input", () => {
    expect(selectMemoriesWithinBudget([])).toEqual({
      selected: [],
      droppedCount: 0,
      deduplicatedCount: 0,
      totalChars: 0,
    });
  });

  it("ranks by importance before score", () => {
    const critical = memory({ id: "critical", text: "critical memory", score: 0.1, importance: "critical" });
    const high = memory({ id: "high", text: "high memory", score: 0.99, importance: "high" });
    const normal = memory({ id: "normal", text: "normal memory", score: 1, importance: "normal" });
    const low = memory({ id: "low", text: "low memory", score: 1, importance: "low" });

    const result = selectMemoriesWithinBudget([low, normal, high, critical]);

    expect(result.selected.map((item) => item.id)).toEqual(["critical", "high", "normal", "low"]);
    expect(result.droppedCount).toBe(0);
  });

  it("ranks higher scores first within the same importance", () => {
    const lowScore = memory({ id: "low-score", text: "lower score", score: 0.2, importance: "high" });
    const highScore = memory({ id: "high-score", text: "higher score", score: 0.9, importance: "high" });

    const result = selectMemoriesWithinBudget([lowScore, highScore]);

    expect(result.selected.map((item) => item.id)).toEqual(["high-score", "low-score"]);
  });

  it("treats omitted importance as normal importance", () => {
    const implicitNormal = memory({ id: "implicit-normal", text: "implicit normal", score: 0.1 });
    const explicitLow = memory({ id: "explicit-low", text: "explicit low", score: 1, importance: "low" });

    const result = selectMemoriesWithinBudget([explicitLow, implicitNormal]);

    expect(result.selected.map((item) => item.id)).toEqual(["implicit-normal", "explicit-low"]);
  });

  it("deduplicates normalized text across whitespace and case differences", () => {
    const winner = memory({
      id: "winner",
      text: "  Alpha   MEMORY \n",
      score: 0.5,
      importance: "critical",
    });
    const duplicateHigh = memory({
      id: "duplicate-high",
      text: "alpha memory",
      score: 0.99,
      importance: "high",
    });
    const duplicateNormal = memory({
      id: "duplicate-normal",
      text: "ALPHA    MEMORY",
      score: 1,
      importance: "normal",
    });
    const unique = memory({ id: "unique", text: "different memory", score: 0.1, importance: "low" });

    const result = selectMemoriesWithinBudget([duplicateNormal, unique, duplicateHigh, winner]);

    expect(result.selected.map((item) => item.id)).toEqual(["winner", "unique"]);
    expect(result.deduplicatedCount).toBe(2);
    expect(result.droppedCount).toBe(0);
    expect(result.totalChars).toBe(winner.text.trim().length + unique.text.trim().length);
  });

  it("applies the maxItems cap and counts only non-duplicate overflow as dropped", () => {
    const first = memory({ id: "first", text: "first", score: 0.9, importance: "critical" });
    const second = memory({ id: "second", text: "second", score: 0.8, importance: "high" });
    const third = memory({ id: "third", text: "third", score: 0.7, importance: "normal" });
    const duplicate = memory({ id: "duplicate", text: " FIRST ", score: 0.6, importance: "low" });

    const result = selectMemoriesWithinBudget([third, duplicate, first, second], { maxItems: 2 });

    expect(result.selected.map((item) => item.id)).toEqual(["first", "second"]);
    expect(result.droppedCount).toBe(1);
    expect(result.deduplicatedCount).toBe(1);
  });

  it("applies the maxChars cap using trimmed text length", () => {
    const tooLong = memory({ id: "too-long", text: "0123456789", score: 1, importance: "critical" });
    const fits = memory({ id: "fits", text: "  four  ", score: 0.9, importance: "high" });
    const doesNotFitAfterFit = memory({ id: "does-not-fit", text: "five!", score: 0.8, importance: "normal" });

    const result = selectMemoriesWithinBudget([doesNotFitAfterFit, fits, tooLong], { maxChars: 8 });

    expect(result.selected.map((item) => item.id)).toEqual(["fits"]);
    expect(result.totalChars).toBe(4);
    expect(result.droppedCount).toBe(2);
  });

  it("allows a selection that exactly reaches the maxChars cap", () => {
    const first = memory({ id: "first", text: "1234", score: 0.9, importance: "high" });
    const second = memory({ id: "second", text: "5678", score: 0.8, importance: "high" });

    const result = selectMemoriesWithinBudget([second, first], { maxChars: 8 });

    expect(result.selected.map((item) => item.id)).toEqual(["first", "second"]);
    expect(result.totalChars).toBe(8);
    expect(result.droppedCount).toBe(0);
  });

  it("breaks ties by updatedAtMs descending and then id ascending", () => {
    const olderB = memory({ id: "b", text: "older b", score: 0.5, importance: "high", updatedAtMs: 100 });
    const newer = memory({ id: "c", text: "newer", score: 0.5, importance: "high", updatedAtMs: 200 });
    const olderA = memory({ id: "a", text: "older a", score: 0.5, importance: "high", updatedAtMs: 100 });
    const missingTimestamp = memory({ id: "d", text: "missing timestamp", score: 0.5, importance: "high" });

    const result = selectMemoriesWithinBudget([missingTimestamp, olderB, newer, olderA]);

    expect(result.selected.map((item) => item.id)).toEqual(["c", "a", "b", "d"]);
  });

  it("uses the exported defaults when options are omitted", () => {
    const items = Array.from({ length: DEFAULT_MAX_MEMORY_ITEMS + 2 }, (_, index) =>
      memory({
        id: `memory-${index}`,
        text: `memory ${index}`,
        score: index / 100,
        importance: "normal",
      }),
    );

    const result = selectMemoriesWithinBudget(items);

    expect(result.selected).toHaveLength(DEFAULT_MAX_MEMORY_ITEMS);
    expect(result.droppedCount).toBe(2);
    expect(result.totalChars).toBeLessThanOrEqual(DEFAULT_MAX_MEMORY_CHARS);
  });
});
