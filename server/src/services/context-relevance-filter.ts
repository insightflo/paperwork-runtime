export interface RelevanceItem {
  id: string;
  text: string;
  tags?: readonly string[];
  mandatory?: boolean;
}

export interface RelevanceFilterOptions {
  minScore?: number;
  maxItems?: number;
}

export interface FilteredRelevanceResult {
  kept: Array<RelevanceItem & { overlapScore: number }>;
  droppedIds: string[];
}

interface ScoredRelevanceEntry {
  item: RelevanceItem;
  overlapScore: number;
  originalIndex: number;
}

const TERM_PATTERN = /[a-z0-9가-힣]{2,}/gu;

export function tokenizeTerms(text: string): Set<string> {
  return new Set(text.toLowerCase().match(TERM_PATTERN) ?? []);
}

function countIntersectingTerms(queryTerms: ReadonlySet<string>, itemTerms: ReadonlySet<string>): number {
  let intersectionCount = 0;
  for (const term of queryTerms) {
    if (itemTerms.has(term)) {
      intersectionCount += 1;
    }
  }
  return intersectionCount;
}

export function filterByQueryRelevance(
  query: string,
  items: readonly RelevanceItem[],
  options?: RelevanceFilterOptions,
): FilteredRelevanceResult {
  const queryTerms = tokenizeTerms(query);
  const minScore = options?.minScore ?? 0.1;
  const scored = items.map((item, originalIndex): ScoredRelevanceEntry => {
    const itemTerms = tokenizeTerms([item.text, ...(item.tags ?? [])].join(" "));
    const intersectionCount = countIntersectingTerms(queryTerms, itemTerms);
    const overlapScore = queryTerms.size === 0
      ? 0
      : Math.round((intersectionCount / queryTerms.size) * 1000) / 1000;

    return {
      item,
      overlapScore,
      originalIndex,
    };
  });

  const mandatoryEntries = scored.filter((entry) => entry.item.mandatory === true);
  const requestedMaxItems = options?.maxItems;
  const maxItems = requestedMaxItems === undefined
    ? undefined
    : Math.max(0, Math.floor(requestedMaxItems));
  const remainingSlots = maxItems === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(0, maxItems - mandatoryEntries.length);
  const selectedNonMandatoryEntries = scored
    .filter((entry) => entry.item.mandatory !== true && entry.overlapScore >= minScore)
    .sort((left, right) => (
      right.overlapScore - left.overlapScore || left.originalIndex - right.originalIndex
    ))
    .slice(0, remainingSlots);

  const keptIndexes = new Set<number>();
  for (const entry of mandatoryEntries) {
    keptIndexes.add(entry.originalIndex);
  }
  for (const entry of selectedNonMandatoryEntries) {
    keptIndexes.add(entry.originalIndex);
  }

  return {
    kept: scored
      .filter((entry) => keptIndexes.has(entry.originalIndex))
      .map((entry) => ({
        ...entry.item,
        overlapScore: entry.overlapScore,
      })),
    droppedIds: scored
      .filter((entry) => !keptIndexes.has(entry.originalIndex))
      .map((entry) => entry.item.id),
  };
}
