export interface SessionTurn {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  tokens: number;
  pinned?: boolean;
}

export interface PruneTurnsOptions {
  maxTokens: number;
  keepRecentTurns?: number;
}

export interface PrunedSessionResult {
  kept: SessionTurn[];
  droppedIds: string[];
  keptTokens: number;
  droppedTokens: number;
}

const DEFAULT_KEEP_RECENT_TURNS = 4;

function sanitizeTokenCount(tokens: number): number {
  return Math.max(0, Math.floor(Number.isFinite(tokens) ? tokens : 0));
}

function sanitizeKeepRecentTurns(keepRecentTurns: number | undefined): number {
  if (keepRecentTurns === undefined || !Number.isFinite(keepRecentTurns)) {
    return DEFAULT_KEEP_RECENT_TURNS;
  }
  return Math.max(0, Math.floor(keepRecentTurns));
}

export function pruneSessionTurns(
  turns: readonly SessionTurn[],
  options: PruneTurnsOptions,
): PrunedSessionResult {
  const maxTokens = Math.max(
    0,
    Math.floor(Number.isFinite(options.maxTokens) ? options.maxTokens : 0),
  );
  const keepRecentTurns = sanitizeKeepRecentTurns(options.keepRecentTurns);
  const normalizedTurns: SessionTurn[] = turns.map((turn) => ({
    ...turn,
    tokens: sanitizeTokenCount(turn.tokens),
  }));
  const selected = new Array<boolean>(normalizedTurns.length).fill(false);
  let keptTokens = 0;

  const selectTurn = (index: number): void => {
    if (selected[index]) return;
    selected[index] = true;
    keptTokens += normalizedTurns[index].tokens;
  };

  normalizedTurns.forEach((turn, index) => {
    if (turn.role === "system" || turn.pinned === true) {
      selectTurn(index);
    }
  });

  const unselectedIndexes = normalizedTurns
    .map((_, index) => index)
    .filter((index) => !selected[index]);
  const recentCandidateIndexes = keepRecentTurns === 0
    ? []
    : unselectedIndexes.slice(-keepRecentTurns).reverse();
  const recentCandidateIndexSet = new Set(recentCandidateIndexes);

  for (const index of recentCandidateIndexes) {
    const turn = normalizedTurns[index];
    if (keptTokens + turn.tokens <= maxTokens) {
      selectTurn(index);
    }
  }

  const olderIndexes = unselectedIndexes
    .filter((index) => !recentCandidateIndexSet.has(index))
    .reverse();

  for (const index of olderIndexes) {
    const turn = normalizedTurns[index];
    if (keptTokens + turn.tokens <= maxTokens) {
      selectTurn(index);
    }
  }

  const kept = normalizedTurns.filter((_, index) => selected[index]);
  const droppedTurns = normalizedTurns.filter((_, index) => !selected[index]);
  const droppedTokens = droppedTurns.reduce((total, turn) => total + turn.tokens, 0);

  return {
    kept,
    droppedIds: droppedTurns.map((turn) => turn.id),
    keptTokens,
    droppedTokens,
  };
}
