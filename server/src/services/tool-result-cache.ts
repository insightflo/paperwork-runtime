export const DEFAULT_TOOL_CACHE_TTL_MS = 60_000;
export const DEFAULT_MAX_CACHED_RESULT_CHARS = 16_000;

export interface CachedToolEntry {
  key: string;
  value: string;
  storedAtMs: number;
  mutationEpoch: number;
}

export interface ToolCacheLookupResult {
  hit: boolean;
  value: string | null;
  reason: "hit" | "miss" | "expired" | "epoch_mismatch";
}

export function lookupToolResultCache(
  entry: CachedToolEntry | undefined,
  nowMs: number,
  currentMutationEpoch: number,
  ttlMs = DEFAULT_TOOL_CACHE_TTL_MS,
): ToolCacheLookupResult {
  if (!entry) {
    return { hit: false, value: null, reason: "miss" };
  }

  if (entry.mutationEpoch !== currentMutationEpoch) {
    return { hit: false, value: null, reason: "epoch_mismatch" };
  }

  if (!(nowMs - entry.storedAtMs < ttlMs)) {
    return { hit: false, value: null, reason: "expired" };
  }

  return { hit: true, value: entry.value, reason: "hit" };
}

export function canCacheToolResult(
  readOnly: boolean,
  resultText: string,
  maxChars = DEFAULT_MAX_CACHED_RESULT_CHARS,
): boolean {
  return readOnly === true && resultText.length > 0 && resultText.length <= maxChars;
}
