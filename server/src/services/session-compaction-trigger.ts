export const DEFAULT_COMPACT_RATIO = 0.72;
export const DEFAULT_MIN_TURNS_BETWEEN_COMPACTIONS = 6;

export interface SessionCompactionInput {
  currentContextTokens: number;
  maxContextTokens: number;
  turnsSinceLastCompaction: number;
  compactRatio?: number;
  minTurnsBetweenCompactions?: number;
  isUrgentOverflow?: boolean;
}

export interface SessionCompactionDecision {
  shouldCompact: boolean;
  utilizationPct: number;
  urgency: "none" | "proactive" | "urgent";
  reason: string;
}

function sanitizeWithMinimum(value: number, minimum: number): number {
  return Number.isNaN(value) ? minimum : Math.max(minimum, value);
}

export function evaluateSessionCompaction(input: SessionCompactionInput): SessionCompactionDecision {
  const currentContextTokens = sanitizeWithMinimum(input.currentContextTokens, 0);
  const maxContextTokens = sanitizeWithMinimum(input.maxContextTokens, 1);
  const turnsSinceLastCompaction = sanitizeWithMinimum(input.turnsSinceLastCompaction, 0);
  const compactRatio = input.compactRatio ?? DEFAULT_COMPACT_RATIO;
  const minTurnsBetweenCompactions = input.minTurnsBetweenCompactions ?? DEFAULT_MIN_TURNS_BETWEEN_COMPACTIONS;

  const ratio = currentContextTokens / maxContextTokens;
  const utilizationPct = Math.round(ratio * 1000) / 10;

  if (input.isUrgentOverflow === true || ratio >= 0.9) {
    return {
      shouldCompact: true,
      utilizationPct,
      urgency: "urgent",
      reason: "urgent_overflow",
    };
  }

  if (ratio >= compactRatio && turnsSinceLastCompaction >= minTurnsBetweenCompactions) {
    return {
      shouldCompact: true,
      utilizationPct,
      urgency: "proactive",
      reason: "proactive_threshold",
    };
  }

  return {
    shouldCompact: false,
    utilizationPct,
    urgency: "none",
    reason: ratio >= compactRatio ? "cooldown_active" : "below_threshold",
  };
}
