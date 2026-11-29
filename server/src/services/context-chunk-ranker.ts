export interface ContextChunk {
  id: string;
  text: string;
  tokens: number;
  relevance: number;
  recencyMs: number;
}

export interface RankChunksOptions {
  maxTokens: number;
  nowMs: number;
  halfLifeMs?: number;
  relevanceWeight?: number;
}

export interface RankedChunkResult {
  selected: Array<ContextChunk & { score: number }>;
  droppedIds: string[];
  usedTokens: number;
}

const DEFAULT_HALF_LIFE_MS = 3_600_000;

function sanitizeNonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function clampUnitInterval(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function sanitizeHalfLifeMs(value: number | undefined): number {
  const halfLifeMs = value ?? DEFAULT_HALF_LIFE_MS;
  if (Number.isNaN(halfLifeMs)) return DEFAULT_HALF_LIFE_MS;
  return Math.max(1, halfLifeMs);
}

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function rankContextChunks(
  chunks: readonly ContextChunk[],
  options: RankChunksOptions,
): RankedChunkResult {
  const maxTokens = sanitizeNonNegativeInteger(options.maxTokens);
  const halfLifeMs = sanitizeHalfLifeMs(options.halfLifeMs);
  const relWeight = clampUnitInterval(options.relevanceWeight ?? 0.7);

  const ranked = chunks
    .map((chunk) => {
      const tokens = sanitizeNonNegativeInteger(chunk.tokens);
      const relevance = clampUnitInterval(chunk.relevance);
      const ageMs = Math.max(0, options.nowMs - chunk.recencyMs);
      const recencyScore = Math.pow(0.5, ageMs / halfLifeMs);
      const score = Math.round((relWeight * relevance + (1 - relWeight) * recencyScore) * 10000) / 10000;

      return {
        ...chunk,
        tokens,
        relevance,
        score,
      };
    })
    .sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      if (left.tokens !== right.tokens) return left.tokens - right.tokens;
      return compareIds(left.id, right.id);
    });

  const selected: Array<ContextChunk & { score: number }> = [];
  const droppedIds: string[] = [];
  let usedTokens = 0;

  for (const chunk of ranked) {
    if (usedTokens + chunk.tokens <= maxTokens) {
      selected.push(chunk);
      usedTokens += chunk.tokens;
    } else {
      droppedIds.push(chunk.id);
    }
  }

  return {
    selected,
    droppedIds,
    usedTokens,
  };
}
