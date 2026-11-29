export interface PromptSectionSnapshot {
  section: string;
  tokens: number;
}

export interface SectionTokenDelta {
  section: string;
  beforeTokens: number;
  afterTokens: number;
  deltaTokens: number;
  deltaPct: number;
}

export interface PromptTokenDiffSummary {
  totalBefore: number;
  totalAfter: number;
  totalDelta: number;
  totalDeltaPct: number;
  addedSections: string[];
  removedSections: string[];
  deltas: SectionTokenDelta[];
}

function sanitizeTokenCount(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.floor(tokens);
}

function compareStringsAscending(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function calculateDeltaPct(deltaTokens: number, beforeTokens: number, afterTokens: number): number {
  if (beforeTokens > 0) return Math.round((deltaTokens / beforeTokens) * 1000) / 10;
  return afterTokens > 0 ? 100 : 0;
}

function aggregateTokenTotals(snapshots: readonly PromptSectionSnapshot[]): Map<string, number> {
  const totals = new Map<string, number>();

  for (const snapshot of snapshots) {
    const currentTokens = totals.get(snapshot.section) ?? 0;
    totals.set(snapshot.section, currentTokens + sanitizeTokenCount(snapshot.tokens));
  }

  return totals;
}

function sumTokenTotals(totals: ReadonlyMap<string, number>): number {
  let sum = 0;
  for (const tokens of totals.values()) {
    sum += tokens;
  }
  return sum;
}

export function diffPromptTokenSnapshots(
  before: readonly PromptSectionSnapshot[],
  after: readonly PromptSectionSnapshot[],
): PromptTokenDiffSummary {
  const beforeTotals = aggregateTokenTotals(before);
  const afterTotals = aggregateTokenTotals(after);
  const sectionNames = Array.from(new Set([...beforeTotals.keys(), ...afterTotals.keys()]))
    .sort(compareStringsAscending);

  const deltas = sectionNames
    .map((section): SectionTokenDelta => {
      const beforeTokens = beforeTotals.get(section) ?? 0;
      const afterTokens = afterTotals.get(section) ?? 0;
      const deltaTokens = afterTokens - beforeTokens;

      return {
        section,
        beforeTokens,
        afterTokens,
        deltaTokens,
        deltaPct: calculateDeltaPct(deltaTokens, beforeTokens, afterTokens),
      };
    })
    .sort((left, right) => {
      const deltaMagnitude = Math.abs(right.deltaTokens) - Math.abs(left.deltaTokens);
      if (deltaMagnitude !== 0) return deltaMagnitude;
      return compareStringsAscending(left.section, right.section);
    });

  const addedSections = sectionNames.filter((section) => !beforeTotals.has(section) && afterTotals.has(section));
  const removedSections = sectionNames.filter((section) => beforeTotals.has(section) && !afterTotals.has(section));
  const totalBefore = sumTokenTotals(beforeTotals);
  const totalAfter = sumTokenTotals(afterTotals);
  const totalDelta = totalAfter - totalBefore;

  return {
    totalBefore,
    totalAfter,
    totalDelta,
    totalDeltaPct: calculateDeltaPct(totalDelta, totalBefore, totalAfter),
    addedSections,
    removedSections,
    deltas,
  };
}
