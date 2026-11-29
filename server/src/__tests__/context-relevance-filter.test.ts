import { describe, expect, it } from "vitest";
import {
  filterByQueryRelevance,
  tokenizeTerms,
} from "../services/context-relevance-filter.js";

describe("tokenizeTerms", () => {
  it("lowercases text and extracts alphanumeric and Hangul tokens of length at least two", () => {
    expect([...tokenizeTerms("Alpha BETA 42 x 컨텍스트 필터!")]).toEqual([
      "alpha",
      "beta",
      "42",
      "컨텍스트",
      "필터",
    ]);
  });

  it("returns an empty set for empty or punctuation-only text", () => {
    expect(tokenizeTerms("").size).toBe(0);
    expect(tokenizeTerms("! - _ ?").size).toBe(0);
  });
});

describe("filterByQueryRelevance", () => {
  it("handles an empty query and empty item list", () => {
    expect(filterByQueryRelevance("", [])).toEqual({
      kept: [],
      droppedIds: [],
    });

    const result = filterByQueryRelevance("", [
      { id: "empty-query", text: "Alpha context" },
    ]);

    expect(result).toEqual({
      kept: [],
      droppedIds: ["empty-query"],
    });
  });

  it("scores English keyword overlap against unique query terms", () => {
    const result = filterByQueryRelevance("alpha beta", [
      { id: "half", text: "Alpha implementation notes" },
      { id: "full", text: "Alpha beta implementation" },
      { id: "none", text: "unrelated" },
    ]);

    expect(result.kept).toEqual([
      { id: "half", text: "Alpha implementation notes", overlapScore: 0.5 },
      { id: "full", text: "Alpha beta implementation", overlapScore: 1 },
    ]);
    expect(result.droppedIds).toEqual(["none"]);
  });

  it("scores Korean keyword overlap", () => {
    const result = filterByQueryRelevance("컨텍스트 필터", [
      { id: "korean-full", text: "컨텍스트 관련 필터" },
      { id: "korean-half", text: "컨텍스트 메모" },
    ]);

    expect(result.kept).toEqual([
      { id: "korean-full", text: "컨텍스트 관련 필터", overlapScore: 1 },
      { id: "korean-half", text: "컨텍스트 메모", overlapScore: 0.5 },
    ]);
    expect(result.droppedIds).toEqual([]);
  });

  it("includes tags when computing overlap score", () => {
    const result = filterByQueryRelevance("release notes", [
      {
        id: "tag-match",
        text: "operational handbook",
        tags: ["release"],
      },
    ]);

    expect(result.kept).toEqual([
      {
        id: "tag-match",
        text: "operational handbook",
        tags: ["release"],
        overlapScore: 0.5,
      },
    ]);
    expect(result.droppedIds).toEqual([]);
  });

  it("applies the minScore threshold to non-mandatory items", () => {
    const result = filterByQueryRelevance("alpha beta gamma delta", [
      { id: "quarter", text: "alpha" },
      { id: "half", text: "alpha beta" },
      { id: "full", text: "alpha beta gamma delta" },
    ], { minScore: 0.5 });

    expect(result.kept.map((item) => item.id)).toEqual(["half", "full"]);
    expect(result.kept.map((item) => item.overlapScore)).toEqual([0.5, 1]);
    expect(result.droppedIds).toEqual(["quarter"]);
  });

  it("selects higher-scoring non-mandatory items first when maxItems caps the result", () => {
    const result = filterByQueryRelevance("alpha beta", [
      { id: "low-first", text: "alpha" },
      { id: "high-second", text: "alpha beta" },
      { id: "none-third", text: "unrelated" },
    ], { maxItems: 1 });

    expect(result.kept).toEqual([
      { id: "high-second", text: "alpha beta", overlapScore: 1 },
    ]);
    expect(result.droppedIds).toEqual(["low-first", "none-third"]);
  });

  it("uses original input order to break equal scores when maxItems is applied", () => {
    const result = filterByQueryRelevance("alpha beta", [
      { id: "first-full", text: "alpha beta" },
      { id: "second-full", text: "beta alpha" },
      { id: "third-full", text: "alpha and beta" },
    ], { maxItems: 2 });

    expect(result.kept.map((item) => item.id)).toEqual([
      "first-full",
      "second-full",
    ]);
    expect(result.droppedIds).toEqual(["third-full"]);
  });

  it("restores original input order after relevance-ranked selection", () => {
    const result = filterByQueryRelevance("alpha beta", [
      { id: "low-first", text: "alpha" },
      { id: "high-second", text: "alpha beta" },
    ], { maxItems: 2 });

    expect(result.kept.map((item) => item.id)).toEqual([
      "low-first",
      "high-second",
    ]);
    expect(result.droppedIds).toEqual([]);
  });

  it("preserves mandatory items regardless of score, minScore, and maxItems", () => {
    const result = filterByQueryRelevance("alpha beta", [
      { id: "mandatory-zero", text: "unrelated", mandatory: true },
      { id: "non-mandatory-full", text: "alpha beta" },
      { id: "mandatory-second", text: "also unrelated", mandatory: true },
    ], { minScore: 1, maxItems: 1 });

    expect(result.kept).toEqual([
      { id: "mandatory-zero", text: "unrelated", mandatory: true, overlapScore: 0 },
      { id: "mandatory-second", text: "also unrelated", mandatory: true, overlapScore: 0 },
    ]);
    expect(result.droppedIds).toEqual(["non-mandatory-full"]);
  });

  it("uses remaining maxItems slots after mandatory items for scored non-mandatory items", () => {
    const result = filterByQueryRelevance("alpha beta", [
      { id: "non-mandatory-low", text: "alpha" },
      { id: "mandatory", text: "unrelated", mandatory: true },
      { id: "non-mandatory-high", text: "alpha beta" },
    ], { maxItems: 2 });

    expect(result.kept.map((item) => item.id)).toEqual([
      "mandatory",
      "non-mandatory-high",
    ]);
    expect(result.droppedIds).toEqual(["non-mandatory-low"]);
  });
});
