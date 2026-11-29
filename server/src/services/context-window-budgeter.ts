export interface ContextSegment {
  id: string;
  role: "system" | "instruction" | "history" | "tool" | "user";
  tokens: number;
  required?: boolean;
  priority?: number;
}

export interface ContextBudgetConfig {
  modelMaxTokens: number;
  reserveOutputTokens: number;
  safetyMarginTokens?: number;
}

export interface ContextBudgetDecision {
  availableInputTokens: number;
  usedTokens: number;
  remainingTokens: number;
  includedIds: string[];
  excludedIds: string[];
  overflowRequiredTokens: number;
}

interface SanitizedSegment {
  index: number;
  id: string;
  tokens: number;
  required: boolean;
  priority: number;
}

function sanitizeTokens(tokens: number): number {
  return Math.max(0, Math.floor(Number.isFinite(tokens) ? tokens : 0));
}

function compareOptionalSegments(left: SanitizedSegment, right: SanitizedSegment): number {
  if (left.priority > right.priority) return -1;
  if (left.priority < right.priority) return 1;
  return left.index - right.index;
}

export function allocateContextWindow(
  segments: readonly ContextSegment[],
  config: ContextBudgetConfig,
): ContextBudgetDecision {
  const modelMaxTokens = sanitizeTokens(config.modelMaxTokens);
  const reserveOutputTokens = sanitizeTokens(config.reserveOutputTokens);
  const safetyMarginTokens = sanitizeTokens(config.safetyMarginTokens ?? 0);
  const availableInputTokens = Math.max(
    0,
    modelMaxTokens - reserveOutputTokens - safetyMarginTokens,
  );
  const sanitizedSegments = segments.map<SanitizedSegment>((segment, index) => ({
    index,
    id: segment.id,
    tokens: sanitizeTokens(segment.tokens),
    required: segment.required === true,
    priority: segment.priority ?? 0,
  }));

  const includedIndexes = new Set<number>();
  let usedTokens = 0;
  let requiredTokensSum = 0;

  for (const segment of sanitizedSegments) {
    if (!segment.required) continue;
    requiredTokensSum += segment.tokens;
    usedTokens += segment.tokens;
    includedIndexes.add(segment.index);
  }

  const optionalSegments = sanitizedSegments
    .filter((segment) => !segment.required)
    .sort(compareOptionalSegments);

  for (const segment of optionalSegments) {
    if (usedTokens + segment.tokens > availableInputTokens) continue;
    usedTokens += segment.tokens;
    includedIndexes.add(segment.index);
  }

  const includedIds: string[] = [];
  const excludedIds: string[] = [];

  for (const segment of sanitizedSegments) {
    if (includedIndexes.has(segment.index)) {
      includedIds.push(segment.id);
    } else {
      excludedIds.push(segment.id);
    }
  }

  return {
    availableInputTokens,
    usedTokens,
    remainingTokens: Math.max(0, availableInputTokens - usedTokens),
    includedIds,
    excludedIds,
    overflowRequiredTokens: Math.max(0, requiredTokensSum - availableInputTokens),
  };
}
