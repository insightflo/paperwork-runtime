import { describe, expect, it } from "vitest";
import { rankContextChunks, type ContextChunk } from "../services/context-chunk-ranker.js";

function makeChunk(overrides: Partial<ContextChunk> & Pick<ContextChunk, "id">): ContextChunk {
  return {
    text: overrides.id,
    tokens: 1,
    relevance: 0,
    recencyMs: 0,
    ...overrides,
  };
}

describe("rankContextChunks", () => {
  it("returns an empty result for an empty chunk list", () => {
    expect(rankContextChunks([], { maxTokens: 100, nowMs: 1_000 })).toEqual({
      selected: [],
      droppedIds: [],
      usedTokens: 0,
    });
  });

  it("applies half-life recency decay", () => {
    const nowMs = 10_000;
    const result = rankContextChunks(
      [
        makeChunk({ id: "quarter", recencyMs: nowMs - 2_000 }),
        makeChunk({ id: "fresh", recencyMs: nowMs }),
        makeChunk({ id: "half", recencyMs: nowMs - 1_000 }),
      ],
      {
        maxTokens: 10,
        nowMs,
        halfLifeMs: 1_000,
        relevanceWeight: 0,
      },
    );

    expect(result.selected.map((chunk) => chunk.id)).toEqual(["fresh", "half", "quarter"]);
    expect(result.selected.map((chunk) => chunk.score)).toEqual([1, 0.5, 0.25]);
  });

  it("shifts ordering between relevance and recency with relevanceWeight", () => {
    const nowMs = 1_000_000;
    const chunks = [
      makeChunk({ id: "relevant-old", relevance: 1, recencyMs: 0 }),
      makeChunk({ id: "irrelevant-new", relevance: 0, recencyMs: nowMs }),
    ];

    const relevanceFirst = rankContextChunks(chunks, {
      maxTokens: 10,
      nowMs,
      halfLifeMs: 1_000,
      relevanceWeight: 0.7,
    });
    const recencyFirst = rankContextChunks(chunks, {
      maxTokens: 10,
      nowMs,
      halfLifeMs: 1_000,
      relevanceWeight: 0.2,
    });

    expect(relevanceFirst.selected.map((chunk) => chunk.id)).toEqual(["relevant-old", "irrelevant-new"]);
    expect(relevanceFirst.selected.map((chunk) => chunk.score)).toEqual([0.7, 0.3]);
    expect(recencyFirst.selected.map((chunk) => chunk.id)).toEqual(["irrelevant-new", "relevant-old"]);
    expect(recencyFirst.selected.map((chunk) => chunk.score)).toEqual([0.8, 0.2]);
  });

  it("uses token and id tie-breakers while greedily filling the budget", () => {
    const nowMs = 5_000;
    const tieOrdered = rankContextChunks(
      [
        makeChunk({ id: "a-wide", tokens: 4, relevance: 1, recencyMs: nowMs }),
        makeChunk({ id: "tie-z", tokens: 3, relevance: 1, recencyMs: nowMs }),
        makeChunk({ id: "z-narrow", tokens: 2, relevance: 1, recencyMs: nowMs }),
        makeChunk({ id: "tie-a", tokens: 3, relevance: 1, recencyMs: nowMs }),
      ],
      {
        maxTokens: 20,
        nowMs,
        relevanceWeight: 1,
      },
    );

    expect(tieOrdered.selected.map((chunk) => chunk.id)).toEqual([
      "z-narrow",
      "tie-a",
      "tie-z",
      "a-wide",
    ]);

    const budgeted = rankContextChunks(
      [
        makeChunk({ id: "tie-z", tokens: 3, relevance: 0.5, recencyMs: nowMs }),
        makeChunk({ id: "tie-a", tokens: 3, relevance: 0.5, recencyMs: nowMs }),
        makeChunk({ id: "oversized", tokens: 6, relevance: 1, recencyMs: nowMs }),
        makeChunk({ id: "filler", tokens: 2, relevance: 0.4, recencyMs: nowMs }),
      ],
      {
        maxTokens: 5,
        nowMs,
        relevanceWeight: 1,
      },
    );

    expect(budgeted.selected.map((chunk) => chunk.id)).toEqual(["tie-a", "filler"]);
    expect(budgeted.droppedIds).toEqual(["oversized", "tie-z"]);
    expect(budgeted.usedTokens).toBe(5);
  });

  it("clamps relevance and relevanceWeight and sanitizes token counts", () => {
    const nowMs = 2_000;
    const result = rankContextChunks(
      [
        makeChunk({ id: "fractional", tokens: 2.9, relevance: 1.7, recencyMs: 0 }),
        makeChunk({ id: "negative", tokens: -3, relevance: -0.5, recencyMs: 0 }),
      ],
      {
        maxTokens: 2.9,
        nowMs,
        halfLifeMs: 0,
        relevanceWeight: 2,
      },
    );

    const fractional = result.selected.find((chunk) => chunk.id === "fractional");
    const negative = result.selected.find((chunk) => chunk.id === "negative");

    expect(result.usedTokens).toBe(2);
    expect(result.droppedIds).toEqual([]);
    expect(fractional?.tokens).toBe(2);
    expect(fractional?.relevance).toBe(1);
    expect(negative?.tokens).toBe(0);
    expect(negative?.relevance).toBe(0);
    expect(result.selected.every((chunk) => Number.isFinite(chunk.score))).toBe(true);
  });

  it("floors halfLifeMs at one millisecond and sanitizes negative maxTokens", () => {
    const halfLifeResult = rankContextChunks(
      [makeChunk({ id: "half-life-floor", recencyMs: 999 })],
      {
        maxTokens: 1,
        nowMs: 1_000,
        halfLifeMs: 0,
        relevanceWeight: 0,
      },
    );

    expect(halfLifeResult.selected[0]?.score).toBe(0.5);

    const zeroBudget = rankContextChunks(
      [
        makeChunk({ id: "positive", tokens: 1 }),
        makeChunk({ id: "zero", tokens: 0 }),
      ],
      {
        maxTokens: -10,
        nowMs: 1_000,
      },
    );

    expect(zeroBudget.selected.map((chunk) => chunk.id)).toEqual(["zero"]);
    expect(zeroBudget.droppedIds).toEqual(["positive"]);
    expect(zeroBudget.usedTokens).toBe(0);
  });
});
