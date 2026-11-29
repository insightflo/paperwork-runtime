import { describe, expect, it } from "vitest";
import { scoreContextCandidates } from "../services/context-priority-scorer.js";

describe("scoreContextCandidates", () => {
  it("applies half-life recency decay", () => {
    const scored = scoreContextCandidates([
      { id: "two-half-lives", text: "oldest", ageMs: 2000 },
      { id: "fresh", text: "newest", ageMs: 0 },
      { id: "one-half-life", text: "middle", ageMs: 1000 },
    ], 1000);

    expect(scored).toEqual([
      { id: "fresh", score: 100, tier: "high" },
      { id: "one-half-life", score: 50, tier: "normal" },
      { id: "two-half-lives", score: 25, tier: "low" },
    ]);
  });

  it("uses the default thirty-minute half-life", () => {
    const thirtyMinutesMs = 30 * 60 * 1000;
    const scored = scoreContextCandidates([
      { id: "half-life", text: "middle", ageMs: thirtyMinutesMs },
      { id: "fresh", text: "newest", ageMs: 0 },
    ]);

    expect(scored).toEqual([
      { id: "fresh", score: 100, tier: "high" },
      { id: "half-life", score: 50, tier: "normal" },
    ]);
  });

  it("adds direct dependency and error signal boosts", () => {
    const scored = scoreContextCandidates([
      { id: "error-only", text: "error", ageMs: 1000, hasErrorSignal: true },
      { id: "plain", text: "plain", ageMs: 1000 },
      { id: "both", text: "both", ageMs: 1000, directDependency: true, hasErrorSignal: true },
      { id: "direct-only", text: "direct", ageMs: 1000, directDependency: true },
    ], 1000);

    expect(scored).toEqual([
      { id: "both", score: 140, tier: "critical" },
      { id: "direct-only", score: 100, tier: "high" },
      { id: "error-only", score: 90, tier: "high" },
      { id: "plain", score: 50, tier: "normal" },
    ]);
  });

  it("assigns exact tier thresholds after rounding", () => {
    const scored = scoreContextCandidates([
      { id: "low", text: "low", ageMs: 132593 },
      { id: "critical", text: "critical", ageMs: 173697, directDependency: true, hasErrorSignal: true },
      { id: "normal", text: "normal", ageMs: 132193 },
      { id: "high", text: "high", ageMs: 32193 },
    ], 100000);

    expect(scored).toEqual([
      { id: "critical", score: 120, tier: "critical" },
      { id: "high", score: 80, tier: "high" },
      { id: "normal", score: 40, tier: "normal" },
      { id: "low", score: 39.9, tier: "low" },
    ]);
  });

  it("breaks score ties by ascending id", () => {
    const scored = scoreContextCandidates([
      { id: "zulu", text: "z", ageMs: 1000 },
      { id: "alpha", text: "a", ageMs: 1000 },
      { id: "mike", text: "m", ageMs: 1000 },
    ], 1000);

    expect(scored.map((candidate) => candidate.id)).toEqual(["alpha", "mike", "zulu"]);
  });

  it("returns an empty array for empty input", () => {
    expect(scoreContextCandidates([])).toEqual([]);
  });
});
