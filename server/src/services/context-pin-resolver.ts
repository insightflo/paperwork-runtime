export interface PinnedContextCandidate {
  id: string;
  tokens: number;
  pinTier: "mandatory" | "recommended" | "optional";
  updatedAtMs: number;
}

export interface PinResolutionResult {
  pinnedIds: string[];
  deferredIds: string[];
  mandatoryTokens: number;
  totalPinnedTokens: number;
  exceedsBudget: boolean;
}

type IndexedPinnedContextCandidate = PinnedContextCandidate & { index: number };

function sanitizeNonNegativeInteger(value: number): number {
  return Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
}

function compareByRecencyThenId(
  left: PinnedContextCandidate,
  right: PinnedContextCandidate,
): number {
  if (left.updatedAtMs !== right.updatedAtMs) {
    return right.updatedAtMs - left.updatedAtMs;
  }
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

export function resolvePinnedContext(
  candidates: readonly PinnedContextCandidate[],
  maxPinnedTokens: number,
): PinResolutionResult {
  const budget = sanitizeNonNegativeInteger(maxPinnedTokens);
  const sanitizedCandidates: IndexedPinnedContextCandidate[] = candidates.map((candidate, index) => ({
    ...candidate,
    tokens: sanitizeNonNegativeInteger(candidate.tokens),
    index,
  }));
  const includedIndexes = new Set<number>();
  let mandatoryTokens = 0;

  for (const candidate of sanitizedCandidates) {
    if (candidate.pinTier !== "mandatory") continue;
    mandatoryTokens += candidate.tokens;
    includedIndexes.add(candidate.index);
  }

  let totalPinnedTokens = mandatoryTokens;
  for (const pinTier of ["recommended", "optional"] as const) {
    const tierCandidates = sanitizedCandidates
      .filter((candidate) => candidate.pinTier === pinTier)
      .sort(compareByRecencyThenId);

    for (const candidate of tierCandidates) {
      if (totalPinnedTokens + candidate.tokens > budget) continue;
      includedIndexes.add(candidate.index);
      totalPinnedTokens += candidate.tokens;
    }
  }

  const pinnedIds: string[] = [];
  const deferredIds: string[] = [];
  for (const candidate of sanitizedCandidates) {
    if (includedIndexes.has(candidate.index)) {
      pinnedIds.push(candidate.id);
    } else {
      deferredIds.push(candidate.id);
    }
  }

  return {
    pinnedIds,
    deferredIds,
    mandatoryTokens,
    totalPinnedTokens,
    exceedsBudget: mandatoryTokens > budget,
  };
}
