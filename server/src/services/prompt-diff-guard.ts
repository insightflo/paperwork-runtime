export const DEFAULT_WARN_GROWTH_PCT = 50;
export const DEFAULT_BLOCK_GROWTH_PCT = 150;
export const DEFAULT_MIN_DELTA_CHARS = 4000;

export interface PromptGrowthGuardInput {
  previousChars: number;
  currentChars: number;
  warnGrowthPct?: number;
  blockGrowthPct?: number;
  minDeltaChars?: number;
}

export interface PromptGrowthGuardResult {
  verdict: "ok" | "warn" | "compact_required";
  deltaChars: number;
  growthPct: number;
  reason: string;
}

function sanitizeCharCount(value: number): number {
  return Number.isNaN(value) || value < 0 ? 0 : value;
}

export function evaluatePromptGrowthGuard(input: PromptGrowthGuardInput): PromptGrowthGuardResult {
  const previousChars = sanitizeCharCount(input.previousChars);
  const currentChars = sanitizeCharCount(input.currentChars);
  const deltaChars = currentChars - previousChars;
  const warnGrowthPct = input.warnGrowthPct ?? DEFAULT_WARN_GROWTH_PCT;
  const blockGrowthPct = input.blockGrowthPct ?? DEFAULT_BLOCK_GROWTH_PCT;
  const minDeltaChars = input.minDeltaChars ?? DEFAULT_MIN_DELTA_CHARS;
  const growthPct = previousChars === 0 ? 0 : Math.round((deltaChars / previousChars) * 1000) / 10;

  if (previousChars === 0) {
    return {
      verdict: "ok",
      deltaChars,
      growthPct,
      reason: "No previous prompt size is available for growth comparison.",
    };
  }

  if (deltaChars < minDeltaChars) {
    return {
      verdict: "ok",
      deltaChars,
      growthPct,
      reason: `Prompt size changed by ${deltaChars} characters, below the minimum delta of ${minDeltaChars} characters.`,
    };
  }

  if (growthPct >= blockGrowthPct) {
    return {
      verdict: "compact_required",
      deltaChars,
      growthPct,
      reason: `Prompt growth of ${growthPct}% reaches the compaction threshold of ${blockGrowthPct}%.`,
    };
  }

  if (growthPct >= warnGrowthPct) {
    return {
      verdict: "warn",
      deltaChars,
      growthPct,
      reason: `Prompt growth of ${growthPct}% reaches the warning threshold of ${warnGrowthPct}%.`,
    };
  }

  return {
    verdict: "ok",
    deltaChars,
    growthPct,
    reason: `Prompt growth of ${growthPct}% is below the warning threshold of ${warnGrowthPct}%.`,
  };
}
