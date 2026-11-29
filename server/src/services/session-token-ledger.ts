export interface SessionTurnUsage {
  turnIndex: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
}

export interface SessionLedgerSummary {
  turnCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  totalTokens: number;
  avgTokensPerTurn: number;
  peakTurnIndex: number | null;
  peakTurnTokens: number;
  cacheHitPct: number;
}

function sanitizeTokenCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function summarizeSessionTokenLedger(
  turns: readonly SessionTurnUsage[],
): SessionLedgerSummary {
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let peakTurnIndex: number | null = null;
  let peakTurnTokens = 0;

  for (const turn of turns) {
    const inputTokens = sanitizeTokenCount(turn.inputTokens);
    const outputTokens = sanitizeTokenCount(turn.outputTokens);
    const cachedTokens = Math.min(sanitizeTokenCount(turn.cachedTokens), inputTokens);
    const turnTokens = inputTokens + outputTokens;

    totalInputTokens += inputTokens;
    totalOutputTokens += outputTokens;
    totalCachedTokens += cachedTokens;

    if (
      peakTurnIndex === null
      || turnTokens > peakTurnTokens
      || (turnTokens === peakTurnTokens && turn.turnIndex < peakTurnIndex)
    ) {
      peakTurnIndex = turn.turnIndex;
      peakTurnTokens = turnTokens;
    }
  }

  const turnCount = turns.length;
  const totalTokens = totalInputTokens + totalOutputTokens;

  return {
    turnCount,
    totalInputTokens,
    totalOutputTokens,
    totalCachedTokens,
    totalTokens,
    avgTokensPerTurn: turnCount === 0 ? 0 : Math.round((totalTokens / turnCount) * 10) / 10,
    peakTurnIndex,
    peakTurnTokens,
    cacheHitPct:
      totalInputTokens > 0 ? Math.round((totalCachedTokens / totalInputTokens) * 1000) / 10 : 0,
  };
}
