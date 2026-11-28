export interface ContextCandidate {
  id: string;
  text: string;
  ageMs: number;
  directDependency?: boolean;
  hasErrorSignal?: boolean;
}

export interface ScoredContextCandidate {
  id: string;
  score: number;
  tier: "critical" | "high" | "normal" | "low";
}

function tierForScore(score: number): ScoredContextCandidate["tier"] {
  if (score >= 120) return "critical";
  if (score >= 80) return "high";
  if (score >= 40) return "normal";
  return "low";
}

export function scoreContextCandidates(
  items: ReadonlyArray<ContextCandidate>,
  halfLifeMs = 30 * 60 * 1000,
): ScoredContextCandidate[] {
  return items
    .map((item) => {
      const recencyScore = 100 * Math.pow(0.5, Math.max(0, item.ageMs) / Math.max(1, halfLifeMs));
      const score = Math.round(
        (recencyScore +
          (item.directDependency === true ? 50 : 0) +
          (item.hasErrorSignal === true ? 40 : 0)) * 10,
      ) / 10;

      return {
        id: item.id,
        score,
        tier: tierForScore(score),
      };
    })
    .sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      if (left.id < right.id) return -1;
      if (left.id > right.id) return 1;
      return 0;
    });
}
