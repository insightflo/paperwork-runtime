export interface TtlContextEntry {
  id: string;
  updatedAtMs: number;
  ttlMs: number;
  sizeBytes: number;
  pinned?: boolean;
}

export interface TtlEvictionOptions {
  nowMs: number;
  maxTotalBytes?: number;
}

export interface TtlEvictionResult {
  keptIds: string[];
  expiredIds: string[];
  capacityEvictedIds: string[];
  keptBytes: number;
  reclaimedBytes: number;
}

type NormalizedTtlContextEntry = {
  id: string;
  updatedAtMs: number;
  ttlMs: number;
  sizeBytes: number;
  pinned: boolean;
  inputIndex: number;
};

function sanitizeSizeBytes(sizeBytes: number): number {
  return Math.max(0, Math.floor(Number.isFinite(sizeBytes) ? sizeBytes : 0));
}

function sanitizeCapacityLimit(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
}

function compareEvictionOrder(left: NormalizedTtlContextEntry, right: NormalizedTtlContextEntry): number {
  if (left.updatedAtMs !== right.updatedAtMs) {
    return left.updatedAtMs - right.updatedAtMs;
  }
  if (left.id !== right.id) {
    return left.id < right.id ? -1 : 1;
  }
  return left.inputIndex - right.inputIndex;
}

export function evictStaleContextEntries(
  entries: readonly TtlContextEntry[],
  options: TtlEvictionOptions,
): TtlEvictionResult {
  const expiredIds: string[] = [];
  const capacityEvictedIds: string[] = [];
  const capacityEvictedInputIndexes = new Set<number>();
  const survivors: NormalizedTtlContextEntry[] = [];
  let keptBytes = 0;
  let reclaimedBytes = 0;

  entries.forEach((entry, inputIndex) => {
    const normalized: NormalizedTtlContextEntry = {
      id: entry.id,
      updatedAtMs: entry.updatedAtMs,
      ttlMs: entry.ttlMs,
      sizeBytes: sanitizeSizeBytes(entry.sizeBytes),
      pinned: entry.pinned === true,
      inputIndex,
    };
    const expiredByTtl = entry.ttlMs <= 0 || options.nowMs - entry.updatedAtMs >= entry.ttlMs;

    if (!normalized.pinned && expiredByTtl) {
      expiredIds.push(normalized.id);
      reclaimedBytes += normalized.sizeBytes;
      return;
    }

    survivors.push(normalized);
    keptBytes += normalized.sizeBytes;
  });

  const maxTotalBytes = sanitizeCapacityLimit(options.maxTotalBytes);
  if (maxTotalBytes !== undefined && keptBytes > maxTotalBytes) {
    const evictionOrder = survivors
      .filter((entry) => !entry.pinned)
      .sort(compareEvictionOrder);

    for (const victim of evictionOrder) {
      if (keptBytes <= maxTotalBytes) break;
      capacityEvictedIds.push(victim.id);
      capacityEvictedInputIndexes.add(victim.inputIndex);
      keptBytes -= victim.sizeBytes;
      reclaimedBytes += victim.sizeBytes;
    }
  }

  const keptIds = survivors
    .filter((entry) => !capacityEvictedInputIndexes.has(entry.inputIndex))
    .map((entry) => entry.id);

  return {
    keptIds,
    expiredIds,
    capacityEvictedIds,
    keptBytes,
    reclaimedBytes,
  };
}
