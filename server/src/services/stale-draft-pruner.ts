export const DEFAULT_KEEP_LATEST_DRAFTS = 2;

export interface ArtifactDraftRevision {
  id: string;
  groupKey: string;
  revision: number;
  chars: number;
  pinned?: boolean;
}

export interface DraftPruneResult {
  keptIds: string[];
  prunedIds: string[];
  savedChars: number;
}

interface IndexedDraft {
  draft: ArtifactDraftRevision;
  index: number;
}

function compareRevisionDescending(left: number, right: number): number {
  const leftIsNaN = Number.isNaN(left);
  const rightIsNaN = Number.isNaN(right);
  if (leftIsNaN || rightIsNaN) {
    if (leftIsNaN && rightIsNaN) return 0;
    return leftIsNaN ? 1 : -1;
  }
  if (left === right) return 0;
  return left > right ? -1 : 1;
}

function compareIdAscending(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function sanitizedChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return chars;
}

export function pruneSupersededDraftRevisions(
  drafts: ReadonlyArray<ArtifactDraftRevision>,
  keepLatestPerGroup = DEFAULT_KEEP_LATEST_DRAFTS,
): DraftPruneResult {
  const groups = new Map<string, IndexedDraft[]>();
  drafts.forEach((draft, index) => {
    const group = groups.get(draft.groupKey) ?? [];
    group.push({ draft, index });
    groups.set(draft.groupKey, group);
  });

  const keepLimit = Math.max(0, Math.floor(keepLatestPerGroup));
  const keptIndexes = new Set<number>();

  for (const group of groups.values()) {
    const sorted = [...group].sort((left, right) => {
      const revisionOrder = compareRevisionDescending(left.draft.revision, right.draft.revision);
      if (revisionOrder !== 0) return revisionOrder;
      return compareIdAscending(left.draft.id, right.draft.id);
    });

    let keptNonPinned = 0;
    for (const entry of sorted) {
      if (entry.draft.pinned === true) {
        keptIndexes.add(entry.index);
        continue;
      }
      if (keptNonPinned < keepLimit) {
        keptIndexes.add(entry.index);
        keptNonPinned += 1;
      }
    }
  }

  const keptIds: string[] = [];
  const prunedIds: string[] = [];
  let savedChars = 0;

  drafts.forEach((draft, index) => {
    if (keptIndexes.has(index)) {
      keptIds.push(draft.id);
      return;
    }
    prunedIds.push(draft.id);
    savedChars += sanitizedChars(draft.chars);
  });

  return { keptIds, prunedIds, savedChars };
}
