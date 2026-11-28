export interface AdapterCandidate {
  adapterType: string;
  model: string;
  healthy: boolean;
  remainingHeadroomPct: number;
  isFreeLocal?: boolean;
}

export interface FallbackSelectionInput {
  failedAdapterType: string;
  candidates: ReadonlyArray<AdapterCandidate>;
  preferFreeLocal?: boolean;
  minHeadroomPct?: number;
}

export interface FallbackSelectionResult {
  selected: AdapterCandidate | null;
  skippedCount: number;
  reason: string;
}

const DEFAULT_MIN_HEADROOM_PCT = 5;

function compareStringsAscending(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isEligibleCandidate(
  candidate: AdapterCandidate,
  failedAdapterType: string,
  minHeadroomPct: number,
): boolean {
  if (candidate.adapterType === failedAdapterType) return false;
  if (!candidate.healthy) return false;
  if (candidate.isFreeLocal === true) return true;
  return candidate.remainingHeadroomPct >= minHeadroomPct;
}

function compareCandidates(
  left: AdapterCandidate,
  right: AdapterCandidate,
  preferFreeLocal: boolean,
): number {
  if (preferFreeLocal) {
    const freeLocalDelta = Number(right.isFreeLocal === true) - Number(left.isFreeLocal === true);
    if (freeLocalDelta !== 0) return freeLocalDelta;
  }

  const headroomDelta = right.remainingHeadroomPct - left.remainingHeadroomPct;
  if (headroomDelta !== 0) return headroomDelta;

  const adapterTypeDelta = compareStringsAscending(left.adapterType, right.adapterType);
  if (adapterTypeDelta !== 0) return adapterTypeDelta;

  return compareStringsAscending(left.model, right.model);
}

export function selectNextFallbackAdapter(input: FallbackSelectionInput): FallbackSelectionResult {
  const minHeadroomPct = input.minHeadroomPct ?? DEFAULT_MIN_HEADROOM_PCT;
  const eligibleCandidates = input.candidates.filter((candidate) =>
    isEligibleCandidate(candidate, input.failedAdapterType, minHeadroomPct)
  );
  const skippedCount = input.candidates.length - eligibleCandidates.length;

  if (eligibleCandidates.length === 0) {
    return {
      selected: null,
      skippedCount,
      reason: "no_eligible_fallback",
    };
  }

  const sortedCandidates = [...eligibleCandidates].sort((left, right) =>
    compareCandidates(left, right, input.preferFreeLocal === true)
  );

  return {
    selected: sortedCandidates[0],
    skippedCount,
    reason: "fallback_selected",
  };
}
