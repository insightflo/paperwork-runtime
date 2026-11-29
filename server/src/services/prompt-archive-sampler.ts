export interface ArchivePromptEntry {
  id: string;
  timestampMs: number;
  text: string;
  priority?: "high" | "normal";
}

export interface SampleArchiveOptions {
  maxChars: number;
  maxEntries: number;
  alwaysKeepLatest?: boolean;
  alwaysKeepOldest?: boolean;
}

export interface SampledArchiveResult {
  kept: ArchivePromptEntry[];
  droppedIds: string[];
  totalChars: number;
  truncatedCount: number;
}

type IndexedArchiveEntry = {
  entry: ArchivePromptEntry;
  originalIndex: number;
};

function compareChronologically(
  left: IndexedArchiveEntry,
  right: IndexedArchiveEntry,
): number {
  if (left.entry.timestampMs < right.entry.timestampMs) return -1;
  if (left.entry.timestampMs > right.entry.timestampMs) return 1;
  return left.originalIndex - right.originalIndex;
}

function emptyResult(entries: readonly ArchivePromptEntry[]): SampledArchiveResult {
  return {
    kept: [],
    droppedIds: entries.map((entry) => entry.id),
    totalChars: 0,
    truncatedCount: entries.length,
  };
}

export function samplePromptArchive(
  entries: readonly ArchivePromptEntry[],
  options: SampleArchiveOptions,
): SampledArchiveResult {
  const maxEntries = Math.floor(options.maxEntries);
  if (entries.length === 0 || options.maxChars <= 0 || maxEntries <= 0) {
    return emptyResult(entries);
  }

  const chronological = entries
    .map((entry, originalIndex) => ({ entry, originalIndex }))
    .sort(compareChronologically);
  const selected = new Set<IndexedArchiveEntry>();
  let usedChars = 0;

  const hasEntryCapacity = () => selected.size < maxEntries;
  const fitsWithinBudget = (candidate: IndexedArchiveEntry) => (
    hasEntryCapacity()
    && usedChars + candidate.entry.text.length <= options.maxChars
  );
  const select = (candidate: IndexedArchiveEntry) => {
    selected.add(candidate);
    usedChars += candidate.entry.text.length;
  };

  const latest = chronological[chronological.length - 1];
  if (options.alwaysKeepLatest !== false && fitsWithinBudget(latest)) {
    select(latest);
  }

  const oldest = chronological[0];
  if (
    options.alwaysKeepOldest === true
    && oldest !== latest
    && fitsWithinBudget(oldest)
  ) {
    select(oldest);
  }

  for (let index = chronological.length - 1; index >= 0; index -= 1) {
    if (!hasEntryCapacity()) break;
    const candidate = chronological[index];
    if (selected.has(candidate) || candidate.entry.priority !== "high") continue;
    if (fitsWithinBudget(candidate)) select(candidate);
  }

  const remainingNormal = chronological.filter((candidate) => (
    !selected.has(candidate) && candidate.entry.priority !== "high"
  ));
  const slotsRemaining = Math.max(0, maxEntries - selected.size);
  if (slotsRemaining > 0 && remainingNormal.length > 0) {
    const step = Math.max(1, Math.ceil(remainingNormal.length / slotsRemaining));
    for (
      let index = 0;
      index < remainingNormal.length && hasEntryCapacity();
      index += step
    ) {
      const candidate = remainingNormal[index];
      if (fitsWithinBudget(candidate)) select(candidate);
    }
  }

  const kept = chronological
    .filter((candidate) => selected.has(candidate))
    .map((candidate) => candidate.entry);
  const droppedIds = chronological
    .filter((candidate) => !selected.has(candidate))
    .map((candidate) => candidate.entry.id);
  const totalChars = kept.reduce((sum, entry) => sum + entry.text.length, 0);

  return {
    kept,
    droppedIds,
    totalChars,
    truncatedCount: entries.length - kept.length,
  };
}
